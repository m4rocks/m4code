import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { RpcError } from "../base/errors.ts";
import { Db } from "../store/db.ts";
import { Auth, MAX_OPEN_CODES, type OpenCode } from "./auth.ts";

let folder: string;
let db: Db;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "m4code-auth-"));
  db = Db.open(join(folder, "state.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

/** A code that is not any of the open ones, for a wrong guess. */
const other = (open: readonly OpenCode[]): string => {
  for (let n = 0; ; n++) {
    const code = String(n).padStart(6, "0");
    if (!open.some((entry) => entry.code === code)) return code;
  }
};

describe("openPairing", () => {
  it("refuses a fifth code rather than evicting a manual one the user is reading", () => {
    const auth = new Auth(db);
    const codes = Array.from({ length: MAX_OPEN_CODES }, () => auth.openPairing().code);
    let thrown: unknown = null;
    try {
      auth.openPairing();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RpcError);
    expect((thrown as RpcError).code).toBe("conflict");
    expect((thrown as RpcError).message).toBe("Too many pairing codes are already open. Wait for one to be used or to expire.");
    // Every code the user opened is still open, the first one included: nothing on a screen was silently killed.
    expect(auth.pairingOpen).toBe(true);
    for (const code of codes) expect(auth.redeem(code, "phone", null)).toHaveProperty("token");
  });

  it("prunes expired codes first, so they never block a fresh one", () => {
    let now = 1_000;
    const auth = new Auth(db, () => now);
    for (let n = 0; n < MAX_OPEN_CODES; n++) auth.openPairing();
    now += 5 * 60 * 1000;
    const fresh = auth.openPairing();
    expect(fresh.code).toMatch(/^\d{6}$/);
    expect(auth.redeem(fresh.code, "phone", null)).toHaveProperty("token");
  });

  it("evicts an invite code when one is open, never a manual one", () => {
    const auth = new Auth(db);
    const manual = Array.from({ length: MAX_OPEN_CODES - 1 }, () => auth.openPairing().code);
    const invite = auth.openInvite(null)!.code;
    const fresh = auth.openPairing();
    expect(auth.redeem(invite, "desk", null)).toHaveProperty("message");
    for (const code of manual) expect(auth.redeem(code, "phone", null)).toHaveProperty("token");
    expect(auth.redeem(fresh.code, "phone", null)).toHaveProperty("token");
  });

  it("still answers null from openInvite when manual codes hold every place", () => {
    const auth = new Auth(db);
    for (let n = 0; n < MAX_OPEN_CODES; n++) auth.openPairing();
    expect(auth.openInvite(null)).toBeNull();
  });

  it("shares wrong guesses across the open codes, so a refused fifth changes nothing", () => {
    const auth = new Auth(db);
    const codes = Array.from({ length: MAX_OPEN_CODES }, () => auth.openPairing());
    expect(auth.redeem(other(codes), "phone", null)).toMatchObject({ message: "Wrong code. 4 attempts left." });
    expect(() => auth.openPairing()).toThrow(RpcError);
    for (const { code } of codes) expect(auth.redeem(code, "phone", null)).toHaveProperty("token");
  });
});
