/**
 * The host's one database (`<data>/state.sqlite`). Migrations are append-only and numbered; a database that has applied
 * a migration this build does not know, or whose ledger disagrees, refuses to open. Every method is synchronous.
 */
import { withAttachments } from "./attachments.ts";
import { withCommands } from "./commands.ts";
import { Connection } from "./connection.ts";
import { withConversation } from "./conversation.ts";
import { withDevices } from "./devices.ts";
import { withGithub } from "./github.ts";
import { withSettingsTable } from "./kv.ts";
import { withLinks } from "./links.ts";
import { withPeers } from "./peers.ts";
import { withProjects } from "./projects.ts";
import { withQueue } from "./queue.ts";
import { withRuns } from "./runs.ts";
import { withSavedTerminals } from "./terminals.ts";
import { withThreads } from "./threads.ts";
import { withUsage } from "./usage.ts";

const Threads = withThreads(withProjects(withCommands(Connection)));
const Conversations = withAttachments(withQueue(withRuns(withConversation(withLinks(withGithub(Threads))))));

export class Db extends withSavedTerminals(withUsage(withDevices(withPeers(withSettingsTable(Conversations))))) {
  /** Opens and migrates the database at `path`; throws a `Failure`. */
  static open(path: string): Db {
    return new Db(path);
  }
}
