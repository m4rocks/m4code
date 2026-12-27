import { mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { messageOf } from "../base/errors.ts";
import type { Host } from "../host.ts";
import * as logging from "../logging.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";

/**
 * A session with no project works in a scratch folder of its own, in the host's data folder. It never becomes a project,
 * and neither does a session started in it again, by a fork or a fresh continuation.
 */

const chatsIn = (data: string) => join(data, "chats");

const chatsRoot = (host: Host) => host.folders.resolve(chatsIn(host.data)) ?? chatsIn(host.data);

export const isChatFolder = (host: Host, folder: string): boolean => isSameOrUnder(folder, chatsRoot(host));

/** Makes the folder of the chat `id`, and returns it resolved, as every session's folder is. */
export function makeChatFolder(host: Host, id: string): string {
  const folder = join(chatsIn(host.data), id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return realpathSync.native(folder);
}

/** Removes a chat folder no session works in any more. Only an empty one: what an agent wrote there is the user's. */
export function dropChatFolder(host: Host, folder: string): void {
  // Only a folder made here, never one inside it.
  if (pathKey(dirname(folder)) !== pathKey(chatsRoot(host))) return;
  if (host.db.threads().some((thread) => isSameOrUnder(thread.cwd, folder))) return;
  try {
    rmdirSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "ENOENT") logging.log("WARN", "removing a chat folder failed", { folder, error: messageOf(error) });
  }
}
