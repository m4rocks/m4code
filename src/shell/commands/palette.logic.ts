import type { ThreadSummary } from "@/protocol/ThreadSummary";

import type { Command } from "./registry";

/** The palette's groups from most to least used; one not named here comes after them, in the order it registered. */
const ORDER = ["Sessions", "View", "Editor", "General", "Host", "Appearance"];

export function sortedGroups(commands: readonly Command[]): [string, Command[]][] {
  const groups = new Map<string, Command[]>();
  for (const command of commands) {
    if (command.hidden === true) continue;
    const key = command.group ?? "Commands";
    const list = groups.get(key);
    if (list) list.push(command);
    else groups.set(key, [command]);
  }
  const rank = (name: string) => (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length);
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b));
}

/** The open sessions to offer, the ones waiting on the user first and then the latest active; at most `limit`. */
export function paletteSessions(threads: readonly ThreadSummary[], current: string | null, limit: number | null): ThreadSummary[] {
  const waiting = (thread: ThreadSummary) => (thread.status === "needsYou" ? 0 : 1);
  return threads
    .filter((thread) => thread.closedAt === null && thread.parentId === null && thread.id !== current)
    .sort((a, b) => waiting(a) - waiting(b) || b.lastActivity - a.lastActivity)
    .slice(0, limit ?? undefined);
}
