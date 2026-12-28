/**
 * `--update`: asks the host running on this data folder to check for and install an update, for a server with no
 * window to show one. It connects as the owner, with the token in `host.json`, which only the host's own user can read.
 */
import type { UpdateState } from "@/protocol/UpdateState";

import { messageOf } from "../base/errors.ts";
import { readOptions } from "../core/options.ts";
import { connectOwner } from "../pair.ts";

/** One call on its own socket, so each can wait as long as it needs: a check downloads and selfchecks a build. */
async function call<T>(data: string, method: string, patienceMs: number): Promise<T> {
  const host = await connectOwner(data, patienceMs);
  if (host === null) throw new Error(`no host is running on ${data}. Start it first.`);
  try {
    return await host.call<T>(method);
  } finally {
    host.close();
  }
}

/** Answers the exit code. */
export async function runUpdate(argv: readonly string[]): Promise<number> {
  const options = readOptions(argv);
  if ("message" in options) {
    process.stderr.write(`m4code: ${options.message}\n`);
    return 2;
  }
  try {
    // A check downloads, unpacks and selfchecks a build, so it waits as long as the host allows itself.
    const checked = await call<UpdateState>(options.data, "update.check", 600_000);
    if (checked.availableVersion === null) {
      if (checked.error !== null) {
        process.stderr.write(`m4code: the check failed: ${checked.error}\n`);
        return 1;
      }
      process.stdout.write("m4code is up to date.\n");
      return 0;
    }
    process.stdout.write(`Update ${checked.availableVersion} is ready. Installing…\n`);
    const installing = await call<UpdateState>(options.data, "update.install", 60_000);
    process.stdout.write(`Restarting into m4code ${installing.availableVersion ?? checked.availableVersion}; the service comes back on its own.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`m4code: ${messageOf(error)}\n`);
    return 1;
  }
}
