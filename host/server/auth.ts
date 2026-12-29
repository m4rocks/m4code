import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import type { NetworkAccess } from "@/protocol/NetworkMember";

import { type Failure, failure, refuse } from "../base/errors.ts";
import { firstBytes } from "../base/text.ts";
import { v7 } from "../base/uuid.ts";
import type { Db } from "../store/db.ts";

/**
 * Who may talk to the host. The window gets a token made at every start and held only in memory; other devices pair with
 * a six-digit code and get a token that can be revoked, of which only the hash is stored. Codes allow five attempts,
 * expire after five minutes, and are compared in constant time.
 *
 * Several codes can be open at once: a linked desktop asking for an invite must not void the code the user is reading off
 * the screen. Every wrong guess spends an attempt from every open code, so more codes give no more guesses, though each
 * guess can hit any of them; few may be open, to keep that small.
 */

export const ALL_SCOPES = ["read", "write", "terminal", "orchestrate", "session"] as const;
const DEVICE_SCOPES = ["read", "write", "terminal", "orchestrate"] as const;

export const MAX_OPEN_CODES = 4;
const ATTEMPTS = 5;
const CODE_LIFETIME_MS = 5 * 60 * 1000;

export interface Identity {
  /** Null for the window's own token. */
  readonly device: string | null;
  readonly scopes: readonly string[];
}

export const allowsScope = (identity: Identity, scope: string): boolean => identity.scopes.includes(scope);

interface PairingCode {
  readonly code: string;
  readonly expiresAt: number;
  attemptsLeft: number;
  /** The user opened it, so it may be on a screen. */
  readonly manual: boolean;
  /** The linked desktop that asked for it. */
  readonly peer: string | null;
  /** What the code gives a computer. */
  readonly access: NetworkAccess;
}

export interface OpenCode {
  readonly code: string;
  readonly expiresAt: number;
}

export interface NewDevice {
  readonly deviceId: string;
  readonly token: string;
}

export interface Redeemed {
  /** Null when the code gives a controlled computer: it creates no device here. */
  readonly deviceId: string | null;
  /** Empty when the code gives a controlled computer. */
  readonly token: string;
  readonly access: NetworkAccess;
  readonly manual: boolean;
}

/** A controlled code needs a computer with a way back. */
export const CONTROLLED_NEEDS_PEER = "This code is for a computer that is Controlled only. Open a Full access code for a phone or browser.";

const LEFT_SCOPE = "network_left";
const LEFT_KEY = "tokens";

export const randomToken = (): string => randomBytes(32).toString("hex");
export const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

function sameSecret(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a, "utf8"), Buffer.from(b, "utf8")];
  return left.length === right.length && timingSafeEqual(left, right);
}

export class Auth {
  readonly #db: Db;
  readonly #now: () => number;
  #open: PairingCode[] = [];
  /** Devices paired with a code the user read, until their first hello names them. */
  readonly #manualDevices = new Set<string>();
  /** The window's own token. */
  readonly bootstrap: string = randomToken();

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  check(token: string): Identity | null {
    if (sameSecret(token, this.bootstrap)) return { device: null, scopes: ALL_SCOPES };
    const found = this.#db.deviceFor(hashToken(token));
    return found === null ? null : { device: found[0], scopes: found[1] };
  }

  /** Whether this token was a computer's until this one left its network, so that computer can be told so. */
  leftWith(token: string): boolean {
    const hashes = this.#db.setting(LEFT_SCOPE, LEFT_KEY);
    return Array.isArray(hashes) && hashes.includes(hashToken(token)) && this.check(token) === null;
  }

  /** This computer leaves its network: remember, by hash, the tokens it had given out. Null forgets them. */
  rememberLeft(hashes: readonly string[] | null): void {
    this.#db.setSetting(LEFT_SCOPE, LEFT_KEY, hashes);
  }

  #prune(): void {
    const now = this.#now();
    this.#open = this.#open.filter((open) => open.expiresAt > now && open.attemptsLeft > 0);
  }

  get pairingOpen(): boolean {
    this.#prune();
    return this.#open.length > 0;
  }

  /** Drop every open code, so one read before a computer was lowered or removed cannot be used after. */
  closeCodes(): void {
    this.#open = [];
  }

  /** Open pairing with a fresh code the user asked for, beside any still open. When every place is taken an invite
   * code gives way, but a code the user is reading never does: with only those open, the ask is refused rather than
   * silently killing a code off a screen. Expired and spent codes are pruned first, so they never block a fresh one. */
  openPairing(access: NetworkAccess = "full"): OpenCode {
    this.#prune();
    if (this.#open.length >= MAX_OPEN_CODES) {
      const invite = this.#open.findIndex((open) => !open.manual);
      if (invite < 0) throw refuse("conflict", "Too many pairing codes are already open. Wait for one to be used or to expire.");
      this.#open.splice(invite, 1);
    }
    return this.#openCode(true, null, access);
  }

  /** Open a code for a linked desktop's client. It never takes the place of one the user asked for: null when those hold
   * every place. `peer` is the desktop that asked, if one did. Invites are always full access. */
  openInvite(peer: string | null): OpenCode | null {
    this.#prune();
    if (this.#open.length >= MAX_OPEN_CODES) {
      const invite = this.#open.findIndex((open) => !open.manual);
      if (invite < 0) return null;
      this.#open.splice(invite, 1);
    }
    return this.#openCode(false, peer, "full");
  }

  #openCode(manual: boolean, peer: string | null, access: NetworkAccess): OpenCode {
    let code: string;
    do code = String(randomInt(1_000_000)).padStart(6, "0");
    while (this.#open.some((open) => open.code === code));
    const expiresAt = this.#now() + CODE_LIFETIME_MS;
    this.#open.push({ code, expiresAt, attemptsLeft: ATTEMPTS, manual, peer, access });
    return { code, expiresAt };
  }

  /**
   * Trade a code for a new device. A code works once. `replaces` is a token the caller held here before; the device it
   * names is revoked, so pairing again leaves no orphan behind, unless the caller holds the revoke back until the
   * pairing stands. `peer` says whether the caller sent a backlink object for a controlled code.
   */
  redeem(
    code: string,
    name: string,
    replaces: string | null,
    options: { readonly peer?: boolean; readonly revokeReplaced?: boolean } = {},
  ): Redeemed | Failure {
    this.#prune();
    if (this.#open.length === 0) return failure("Pairing is not open on this host, or its code expired. Open pairing on the host again.");
    // Compared against every code, so the time taken says nothing about which one was close.
    const hit = this.#open.filter((open) => sameSecret(code.trim(), open.code))[0];
    if (hit === undefined) {
      for (const open of this.#open) open.attemptsLeft--;
      const left = Math.max(...this.#open.map((open) => open.attemptsLeft));
      this.#prune();
      return failure(left === 0 ? "Wrong code. Open pairing on the host again." : `Wrong code. ${left} attempts left.`);
    }
    // A controlled code needs a computer with a way back, and only a matched code tells us it is controlled.
    if (hit.access === "controlled" && options.peer === false) return failure(CONTROLLED_NEEDS_PEER);
    this.#open = this.#open.filter((open) => open !== hit);
    if (hit.access === "controlled") {
      return { deviceId: null, token: "", access: "controlled", manual: hit.manual };
    }
    if (options.revokeReplaced !== false) {
      const old = replaces === null ? null : (this.check(replaces)?.device ?? null);
      if (old !== null) this.#db.revokeDevice(old);
    }
    const device = this.#addDevice(name, hit.peer);
    if (hit.manual) this.#manualDevices.add(device.deviceId);
    return { ...device, access: "full", manual: hit.manual };
  }

  /** Whether this device came from a manual code, answering yes once per device. */
  takeManual(deviceId: string): boolean {
    return this.#manualDevices.delete(deviceId);
  }

  /** A device's token without a code: for a desktop that links back to this one. */
  mintDevice(name: string): NewDevice {
    return this.#addDevice(name, null);
  }

  #addDevice(name: string, peer: string | null): NewDevice {
    const [deviceId, token] = [v7(), randomToken()];
    this.#db.addDevice(deviceId, firstBytes(name.trim(), 200) || "Unnamed device", hashToken(token), DEVICE_SCOPES, peer);
    return { deviceId, token };
  }
}
