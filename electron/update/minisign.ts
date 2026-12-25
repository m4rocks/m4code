/**
 * Checks a download against the release's signature the way Tauri's updater does, so releases signed with the same key
 * keep working: a minisign signature over the file (or its BLAKE2b-512), a second one over the signature and its
 * trusted comment, and the version that comment records.
 *
 * Stricter than Tauri's default in one way: a signature that records no version is refused. The manifest is not signed,
 * so without it an old release could be offered as a new one.
 */
import { createPublicKey, verify } from "node:crypto";

import { Blake2b } from "./blake2b.ts";

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

const refused = (why: string): Error => new Error(`The update's signature ${why}.`);

/** The two base64 layers Tauri writes: the whole minisign file, and each line in it. */
function lines(wrapped: string): string[] {
  return Buffer.from(wrapped.trim(), "base64").toString("utf8").split(/\r?\n/);
}

function decoded(line: string | undefined, length: number): Buffer {
  const bytes = Buffer.from(line ?? "", "base64");
  if (bytes.length !== length) throw refused("is not one m4code can read");
  return bytes;
}

interface Signature {
  readonly prehashed: boolean;
  readonly keyId: Buffer;
  readonly signature: Buffer;
  readonly comment: string;
  readonly global: Buffer;
}

function readSignature(wrapped: string): Signature {
  const [, first, third, fourth] = lines(wrapped);
  const bytes = decoded(first, 74);
  const algorithm = bytes.toString("latin1", 0, 2);
  const prefix = "trusted comment: ";
  if ((algorithm !== "ED" && algorithm !== "Ed") || !third?.startsWith(prefix)) throw refused("is not one m4code can read");
  return {
    prehashed: algorithm === "ED",
    keyId: bytes.subarray(2, 10),
    signature: bytes.subarray(10),
    comment: third.slice(prefix.length),
    global: decoded(fourth, 64),
  };
}

export class Verifier {
  readonly #signature: Signature;
  readonly #key: Buffer;
  readonly #hash: Blake2b | null;
  readonly #parts: Uint8Array[] = [];

  /** Throws at once for a signature that no file could satisfy. */
  constructor(publicKey: string, signature: string) {
    const key = decoded(lines(publicKey)[1], 42);
    this.#signature = readSignature(signature);
    if (!key.subarray(2, 10).equals(this.#signature.keyId)) throw refused("was made with another key");
    this.#key = key.subarray(10);
    this.#hash = this.#signature.prehashed ? new Blake2b() : null;
  }

  update(part: Uint8Array): void {
    if (this.#hash === null) this.#parts.push(part);
    else this.#hash.update(part);
  }

  /** Throws unless everything fed in is the file that was signed as `version`. */
  finish(version: string): void {
    const { signature, comment, global } = this.#signature;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, this.#key]), format: "der", type: "spki" });
    const signed = this.#hash === null ? Buffer.concat(this.#parts) : this.#hash.digest();
    if (!verify(null, signed, key, signature)) throw refused("does not match the download");
    if (!verify(null, Buffer.concat([signature, Buffer.from(comment, "utf8")]), key, global)) throw refused("has a comment that was changed");
    const recorded = comment.split("\t").find((field) => field.startsWith("version:"))?.slice("version:".length);
    if (recorded === undefined) throw refused("does not say which version it is for");
    if (recorded.replace(/^v/, "") !== version.replace(/^v/, "")) throw refused(`is for version ${recorded}, not ${version}`);
  }
}
