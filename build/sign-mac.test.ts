import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { requirement, signMac } from "./sign-mac.mjs";

const folder = mkdtempSync(join(tmpdir(), "m4code-sign-mac-"));
const path = join(folder, "m4code_1.0.0_aarch64.app.tar.gz");
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => writeFileSync(path, "as packaged"));

describe("signing the Mac app", () => {
  it.each([undefined, ""])("stops a release without the key (%j)", (key) => {
    expect(() => signMac({ path, key })).toThrow("MAC_SIGNING_KEY must be set");
  });

  it("refuses a key that is not the committed certificate's, and leaves the archive alone", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => signMac({ path, key })).toThrow("is not the key of build/mac-certificate.pem");
    expect(readFileSync(path, "utf8")).toBe("as packaged");
    expect(readdirSync(folder)).toEqual(["m4code_1.0.0_aarch64.app.tar.gz"]);
  });

  it("looks for the rule as Apple's csreq compiles it", () => {
    // csreq -r '=identifier "rocks.m4.code.spike" and certificate root = H"d5d7…3cd7"' -b /dev/stdout | xxd -p
    const compiled =
      "fade0c000000004c00000001000000060000000200000013726f636b732e6d342e636f64652e7370696b650000000004" +
      "ffffffff00000014d5d788d5f722fc00228ac01e3769eb7b66323cd7";
    const certificate = new X509Certificate(readFileSync("build/mac-certificate.pem"));
    expect(requirement("rocks.m4.code.spike", certificate).toString("hex")).toBe(compiled);
  });
});
