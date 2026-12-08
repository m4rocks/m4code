/**
 * The GitHub dialog's own logic: how recent an issue or pull request is, in the compact form a list row has room
 * for. The host does the filtering and sorting (`github.list`); this only formats.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function updatedLabel(updatedAt: number, now: number): string {
  const elapsed = now - updatedAt;
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  const days = Math.floor(elapsed / DAY);
  if (days < 30) return `${days}d ago`;
  return new Date(updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export type GithubKind = "issues" | "pulls";
export type GithubState = "open" | "closed";

export const KINDS: readonly GithubKind[] = ["issues", "pulls"];
export const STATES: readonly GithubState[] = ["open", "closed"];

export function kindLabel(kind: GithubKind): string {
  return kind === "issues" ? "Issues" : "Pull requests";
}

export function stateLabel(state: GithubState): string {
  return state === "open" ? "Open" : "Closed";
}
