import { createHash } from "node:crypto";
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import type { Db } from "../store/db.ts";

/** The largest file a message may carry. */
export const MAX_ATTACHMENT = 50 * 1024 * 1024;

/** The files users attach to messages, stored by the hash of what is in them. */
export class Attachments {
  readonly #db: Db;
  readonly folder: string;

  constructor(db: Db, data: string) {
    this.#db = db;
    this.folder = join(data, "blobs");
  }

  path(sha: string): string {
    return join(this.folder, sha);
  }

  /** Give the file written at `partial` its row. The file and the row go in together, with nothing in between: the sweep
   * deletes a file it finds no row for. */
  keep(partial: string, id: string, sha: string, name: string, mime: string, bytes: number): void {
    if (!existsSync(this.path(sha))) renameSync(partial, this.path(sha));
    this.#db.addAttachment(id, sha, name, mime, bytes);
  }

  /** Store bytes the host already holds, and answer the new attachment's id. Synchronous, so a caller can decide to send
   * and store in one step. */
  add(content: Uint8Array, name: string, mime: string): string {
    if (content.byteLength > MAX_ATTACHMENT) throw new Error("Attachments are limited to 50 MB.");
    const id = v7();
    const partial = join(this.folder, `${id}.partial`);
    try {
      writeFileSync(partial, content, { flag: "wx" });
      this.keep(partial, id, createHash("sha256").update(content).digest("hex"), name, mime, content.byteLength);
      return id;
    } finally {
      rmSync(partial, { force: true });
    }
  }

  /** Refuse a message that names an attachment this host does not have (uploaded to another device, or expired in an old
   * draft), so it is never sent without what the user attached to it. */
  check(ids: readonly string[]): RpcError | null {
    const missing = ids.some((id) => {
      const sha = this.#db.attachmentSha(id);
      return sha === null || !isFile(this.path(sha));
    });
    return missing ? refuse("not_found", "An attachment is no longer available on this device. Remove it and attach it again.") : null;
  }

  /** The content block for an attachment: an image inline, anything else as a link to the file. */
  block(id: string, threadId: string): Effect.Effect<object | null> {
    return Effect.suspend((): Effect.Effect<object | null> => {
      const claimed = this.#db.claimAttachment(id, threadId);
      if (claimed === null) return Effect.succeed(null);
      const [sha, name, mimeType] = claimed;
      const path = this.path(sha);
      if (!mimeType.startsWith("image/")) {
        return Effect.succeed({ type: "resource_link", uri: pathToFileURL(path).href, name, mimeType });
      }
      return Effect.promise(() =>
        readFile(path).then(
          (bytes) => ({ type: "image", mimeType, data: bytes.toString("base64") }),
          () => null,
        ),
      );
    });
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
