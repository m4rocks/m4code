import type { ThreadSummary } from "@/protocol/ThreadSummary";

/** `id` and every session below it, itself first. Each is listed once, also when a damaged row is its own ancestor. */
export function treeOf(all: readonly ThreadSummary[], id: string): readonly string[] {
  const children = new Map<string, string[]>();
  for (const thread of all) {
    if (thread.parentId === null) continue;
    const siblings = children.get(thread.parentId);
    if (siblings === undefined) children.set(thread.parentId, [thread.id]);
    else siblings.push(thread.id);
  }
  // A set can grow while it is walked, and takes nothing twice.
  const tree = new Set([id]);
  for (const parent of tree) for (const child of children.get(parent) ?? []) tree.add(child);
  return [...tree];
}

/** Whether a session is closed, itself or with the one it works for. */
export function isClosed(all: readonly ThreadSummary[], thread: ThreadSummary): boolean {
  const seen = new Set<string>();
  for (let at: ThreadSummary | undefined = thread; at !== undefined && !seen.has(at.id); ) {
    if (at.closedAt !== null) return true;
    seen.add(at.id);
    const { parentId }: ThreadSummary = at;
    at = parentId === null ? undefined : all.find((other) => other.id === parentId);
  }
  return false;
}
