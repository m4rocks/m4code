/**
 * Signs like `tauri signer sign`, with a throwaway key: for the updater's tests and for trying an update on a spike
 * build. Real releases are signed by the release, with the real key.
 */
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";

import { Blake2b } from "../update/blake2b.ts";

export interface TestKey {
  /** As `tauri.conf.json` holds a public key. */
  readonly publicKey: string;
  readonly sign: (bytes: Uint8Array, version: string | null, prehashed?: boolean) => string;
}

const wrap = (lines: string[]): string => Buffer.from(`${lines.join("\n")}\n`).toString("base64");

export function testKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const signed = (data: Uint8Array, key: KeyObject) => sign(null, data, key);
  return {
    publicKey: wrap(["untrusted comment: minisign public key", Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")]),
    sign: (bytes, version, prehashed = true) => {
      const signature = signed(prehashed ? new Blake2b().update(bytes).digest() : bytes, privateKey);
      const comment = `timestamp:0\tfile:test${version === null ? "" : `\tversion:${version}`}`;
      return wrap([
        "untrusted comment: signature from a test key",
        Buffer.concat([Buffer.from(prehashed ? "ED" : "Ed"), id, signature]).toString("base64"),
        `trusted comment: ${comment}`,
        signed(Buffer.concat([signature, Buffer.from(comment)]), privateKey).toString("base64"),
      ]);
    },
  };
}
