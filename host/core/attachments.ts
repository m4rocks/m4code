import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import type { Db } from "../store/db.ts";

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
