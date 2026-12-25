import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import { type Failure, failure } from "../base/errors.ts";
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
}

export interface OpenCode {
  readonly code: string;
  readonly expiresAt: number;
}

export interface NewDevice {
  readonly deviceId: string;
  readonly token: string;
}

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

  #prune(): void {
    const now = this.#now();
    this.#open = this.#open.filter((open) => open.expiresAt > now && open.attemptsLeft > 0);
  }

  get pairingOpen(): boolean {
    this.#prune();
    return this.#open.length > 0;
  }

  /** Open pairing with a fresh code the user asked for, beside any still open. */
  openPairing(): OpenCode {
    this.#prune();
    if (this.#open.length >= MAX_OPEN_CODES) {
      const invite = this.#open.findIndex((open) => !open.manual);
      this.#open.splice(Math.max(invite, 0), 1);
    }
    return this.#openCode(true, null);
  }

  /** Open a code for a linked desktop's client. It never takes the place of one the user asked for: null when those hold
   * every place. `peer` is the desktop that asked, if one did. */
  openInvite(peer: string | null): OpenCode | null {
    this.#prune();
    if (this.#open.length >= MAX_OPEN_CODES) {
      const invite = this.#open.findIndex((open) => !open.manual);
      if (invite < 0) return null;
      this.#open.splice(invite, 1);
    }
    return this.#openCode(false, peer);
  }

  #openCode(manual: boolean, peer: string | null): OpenCode {
    let code: string;
    do code = String(randomInt(1_000_000)).padStart(6, "0");
    while (this.#open.some((open) => open.code === code));
    const expiresAt = this.#now() + CODE_LIFETIME_MS;
    this.#open.push({ code, expiresAt, attemptsLeft: ATTEMPTS, manual, peer });
    return { code, expiresAt };
  }

  /** Trade a code for a new device. A code works once. `replaces` is a token the caller held here before; the device it
   * names is revoked, so pairing again leaves no orphan behind. */
  redeem(code: string, name: string, replaces: string | null): NewDevice | Failure {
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
    this.#open = this.#open.filter((open) => open !== hit);
    const old = replaces === null ? null : (this.check(replaces)?.device ?? null);
    if (old !== null) this.#db.revokeDevice(old);
    return this.#addDevice(name, hit.peer);
  }

  /** A device's token without a code: for a desktop that links back to this one. */
  mintDevice(name: string): NewDevice {
    return this.#addDevice(name, null);
  }

  #addDevice(name: string, peer: string | null): NewDevice {
    const [deviceId, token] = [v7(), randomToken()];
    this.#db.addDevice(deviceId, name.trim() || "Unnamed device", hashToken(token), DEVICE_SCOPES, peer);
    return { deviceId, token };
  }
}
