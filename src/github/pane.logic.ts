import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubState } from "@/protocol/GithubState";

export type ReviewFilter = "" | "none" | "required" | "approved" | "changes" | "draft" | "ready";
export type ChecksFilter = "" | "success" | "failure" | "pending";
export type SortFilter = "" | "oldest" | "updated" | "least-updated" | "comments" | "least-comments";
export type ValueFilter = "author" | "label" | "assignee" | "milestone";

export interface ListQuery {
  kind: GithubKind;
  state: GithubState;
  search: string;
  author: string;
  label: string;
  assignee: string;
  milestone: string;
  review: ReviewFilter;
  checks: ChecksFilter;
  sort: SortFilter;
}

export function initialQuery(kind: GithubKind): ListQuery {
  return { kind, state: "open", search: "", author: "", label: "", assignee: "", milestone: "", review: "", checks: "", sort: "" };
}

export type QueryAction =
  | { type: "state"; state: GithubState }
  | { type: "search"; text: string }
  | { type: "filter"; field: ChipId; value: string }
  | { type: "clear" };

export function listQuery(query: ListQuery, action: QueryAction): ListQuery {
  switch (action.type) {
    case "state":
      return { ...query, state: action.state };
    case "search":
      return parseQuery(action.text, query);
    case "filter":
      return { ...query, [action.field]: action.value.trim() };
    case "clear":
      return { ...initialQuery(query.kind), state: query.state };
  }
}

function tokens(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
    } else if (/\s/.test(ch) && !quoted) {
      if (current !== "") out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current !== "") out.push(current);
  return out;
}

const QUALIFIERS: readonly ValueFilter[] = ["author", "label", "assignee", "milestone"];
const invert = <T extends string>(map: Record<Exclude<T, "">, string>): Record<string, T> =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [v, k as T]));

const REVIEW_TOKENS: Record<Exclude<ReviewFilter, "">, string> = {
  none: "review:none",
  required: "review:required",
  approved: "review:approved",
  changes: "review:changes_requested",
  draft: "draft:true",
  ready: "draft:false",
};
const CHECKS_TOKENS: Record<Exclude<ChecksFilter, "">, string> = {
  success: "status:success",
  failure: "status:failure",
  pending: "status:pending",
};
const SORT_TOKENS: Record<Exclude<SortFilter, "">, string> = {
  oldest: "sort:created-asc",
  updated: "sort:updated-desc",
  "least-updated": "sort:updated-asc",
  comments: "sort:comments-desc",
  "least-comments": "sort:comments-asc",
};

const REVIEW_VALUES = invert<ReviewFilter>(REVIEW_TOKENS);
const CHECKS_VALUES = invert<ChecksFilter>(CHECKS_TOKENS);
const SORT_VALUES = invert<SortFilter>(SORT_TOKENS);

function extraTokens(query: ListQuery): string[] {
  return [
    query.review && REVIEW_TOKENS[query.review],
    query.checks && CHECKS_TOKENS[query.checks],
    query.sort && SORT_TOKENS[query.sort],
  ].filter(Boolean) as string[];
}

/** The value filters that are set, by field. */
function qualifiersOf(query: ListQuery): [ValueFilter, string][] {
  return QUALIFIERS.map((field): [ValueFilter, string] => [field, query[field].trim()]).filter(([, value]) => value !== "");
}

function filterTokens(query: ListQuery): string[] {
  return [
    ...qualifiersOf(query).map(([field, value]) => `${field}:${/\s/.test(value) ? `"${value}"` : value}`),
    ...extraTokens(query),
  ];
}

export function formatQuery(query: ListQuery): string {
  return [`is:${query.state}`, ...filterTokens(query), query.search.trim()].filter(Boolean).join(" ");
}

export function parseQuery(text: string, query: ListQuery): ListQuery {
  const next = initialQuery(query.kind);
  const free: string[] = [];
  for (const token of tokens(text.trim())) {
    const lower = token.toLowerCase();
    const colon = lower.indexOf(":");
    const key = colon === -1 ? "" : lower.slice(0, colon);
    const value = colon === -1 ? "" : token.slice(colon + 1).replace(/^"|"$/g, "");
    if (lower === "is:open" || lower === "is:closed" || lower === "is:merged") {
      next.state = lower.slice(3) as GithubState;
    } else if ((QUALIFIERS as readonly string[]).includes(key)) {
      next[key as ValueFilter] = value;
    } else if ((key === "review" || key === "draft") && REVIEW_VALUES[lower] !== undefined) {
      next.review = REVIEW_VALUES[lower];
    } else if (key === "status" && CHECKS_VALUES[lower] !== undefined) {
      next.checks = CHECKS_VALUES[lower];
    } else if (key === "sort" && SORT_VALUES[lower] !== undefined) {
      next.sort = SORT_VALUES[lower];
    } else {
      free.push(token);
    }
  }
  next.search = free.join(" ");
  return next;
}

export type ItemsParams = { kind: GithubKind; state: GithubState; search?: string } & Partial<Record<ValueFilter, string>>;

export function itemsParams(query: ListQuery): ItemsParams {
  const search = [query.search.trim(), ...extraTokens(query)].filter(Boolean).join(" ");
  return { kind: query.kind, state: query.state, ...(search ? { search } : {}), ...Object.fromEntries(qualifiersOf(query)) };
}

export type ChipId = ValueFilter | "review" | "checks" | "sort";
export interface Chip {
  id: ChipId;
  label: string;
  active: boolean;
}

const REVIEW_LABELS: Record<Exclude<ReviewFilter, "">, string> = {
  none: "No reviews",
  required: "Required",
  approved: "Approved",
  changes: "Changes requested",
  draft: "Drafts",
  ready: "Hide drafts",
};
const CHECKS_LABELS: Record<Exclude<ChecksFilter, "">, string> = {
  success: "Passing",
  failure: "Failing",
  pending: "Pending",
};

export const SORT_CHOICES: { value: SortFilter; label: string }[] = [
  { value: "", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "updated", label: "Recently updated" },
  { value: "least-updated", label: "Least recently updated" },
  { value: "comments", label: "Most commented" },
  { value: "least-comments", label: "Least commented" },
];
const SORT_LABELS = Object.fromEntries(SORT_CHOICES.map((c) => [c.value, c.label])) as Record<SortFilter, string>;

export const REVIEW_CHOICES: { value: ReviewFilter; label: string }[] = [
  { value: "", label: "Any review state" },
  { value: "none", label: "No reviews" },
  { value: "required", label: "Review required" },
  { value: "approved", label: "Approved" },
  { value: "changes", label: "Changes requested" },
  { value: "draft", label: "Drafts only" },
  { value: "ready", label: "Hide drafts" },
];

export const CHECKS_CHOICES: { value: ChecksFilter; label: string }[] = [
  { value: "", label: "Any status" },
  { value: "success", label: "Checks passing" },
  { value: "failure", label: "Checks failing" },
  { value: "pending", label: "Checks pending" },
];

export function chipsOf(query: ListQuery): Chip[] {
  const chips: Chip[] = QUALIFIERS.map((id) => {
    const name = id[0].toUpperCase() + id.slice(1);
    return { id, label: query[id] === "" ? name : `${name}: ${query[id]}`, active: query[id] !== "" };
  });
  if (query.kind === "pulls") {
    chips.push(
      { id: "review", label: query.review === "" ? "Review" : `Review: ${REVIEW_LABELS[query.review]}`, active: query.review !== "" },
      { id: "checks", label: query.checks === "" ? "Checks" : `Checks: ${CHECKS_LABELS[query.checks]}`, active: query.checks !== "" },
    );
  }
  chips.push({ id: "sort", label: SORT_LABELS[query.sort], active: query.sort !== "" });
  return chips;
}

export function hasFilters(query: ListQuery): boolean {
  return filterTokens(query).length > 0 || query.search.trim() !== "";
}

export function ago(seconds: number, now: number): string {
  const elapsed = Math.max(0, Math.floor(now / 1000) - seconds);
  if (elapsed < 60) return "now";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86_400) return `${Math.floor(elapsed / 3600)}h`;
  if (elapsed < 604_800) return `${Math.floor(elapsed / 86_400)}d`;
  if (elapsed < 52 * 604_800) return `${Math.floor(elapsed / 604_800)}w`;
  return `${Math.floor(elapsed / (52 * 604_800))}y`;
}

export function rowMeta(item: GithubItem, now: number): string {
  const verb = item.state === "merged" ? "merged" : item.state === "closed" ? "closed" : "opened";
  const ts = item.state === "open" ? item.created : item.updated;
  return `#${item.number} ${verb} ${ago(ts, now)} by ${item.author}`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function openedLine(item: GithubItem, now: number): string {
  const verb = item.state === "merged" ? "merged" : "opened";
  return `${item.author} ${verb} ${ago(item.created, now)} · ${plural(item.comments, "comment")}`;
}

export type Tone = "open" | "closed" | "merged" | "neutral" | "pending";
export type StateIcon =
  | "circle-dot"
  | "circle-slash"
  | "circle-check"
  | "git-merge"
  | "git-pull-request"
  | "git-pull-request-closed"
  | "git-pull-request-draft";

export interface StateStyle {
  icon: StateIcon;
  tone: Tone;
  pill: string;
}

export function stateStyle(item: Pick<GithubItem, "kind" | "state" | "draft" | "notPlanned">): StateStyle {
  if (item.kind === "issues") {
    if (item.state === "open") return { icon: "circle-dot", tone: "open", pill: "Open" };
    if (item.notPlanned) return { icon: "circle-slash", tone: "neutral", pill: "Not planned" };
    return { icon: "circle-check", tone: "merged", pill: "Closed" };
  }
  if (item.state === "merged") return { icon: "git-merge", tone: "merged", pill: "Merged" };
  if (item.state === "closed") return { icon: "git-pull-request-closed", tone: "closed", pill: "Closed" };
  if (item.draft) return { icon: "git-pull-request-draft", tone: "neutral", pill: "Draft" };
  return { icon: "git-pull-request", tone: "open", pill: "Open" };
}

const PASS_CHECKS = ["SUCCESS", "NEUTRAL", "SKIPPED"];
const FAIL_CHECKS = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

export function checkTone(result: string): Tone {
  const upper = result.toUpperCase();
  return PASS_CHECKS.includes(upper) ? "open" : FAIL_CHECKS.includes(upper) ? "closed" : "pending";
}

export function reviewTag(review: string | null): { label: string; tone: Tone } | null {
  if (review === "APPROVED") return { label: "Approved", tone: "open" };
  if (review === "CHANGES_REQUESTED") return { label: "Changes", tone: "closed" };
  return null;
}

const REVIEW_STATES: Record<string, { icon: StateIcon; tone: Tone; verb: string }> = {
  APPROVED: { icon: "circle-check", tone: "open", verb: "approved these changes" },
  CHANGES_REQUESTED: { icon: "circle-slash", tone: "closed", verb: "requested changes" },
  DISMISSED: { icon: "circle-dot", tone: "neutral", verb: "had a review dismissed" },
  PENDING: { icon: "circle-dot", tone: "pending", verb: "has a pending review" },
  // Someone asked to review, who has not yet: only the reviewers list has these.
  REQUESTED: { icon: "circle-dot", tone: "pending", verb: "reviewed" },
};

export function reviewStyle(state: string): { icon: StateIcon; tone: Tone; verb: string } {
  return REVIEW_STATES[state.toUpperCase()] ?? { icon: "circle-dot", tone: "neutral", verb: "reviewed" };
}

const ASSOCIATIONS: Record<string, string> = {
  OWNER: "Owner",
  MEMBER: "Member",
  COLLABORATOR: "Collaborator",
  CONTRIBUTOR: "Contributor",
  FIRST_TIME_CONTRIBUTOR: "First-time contributor",
  FIRST_TIMER: "First-timer",
  MANNEQUIN: "Mannequin",
};
export const associationBadge = (assoc: string): string | null => ASSOCIATIONS[assoc] ?? null;

const EMOJI: Record<string, string> = {
  THUMBS_UP: "👍",
  THUMBS_DOWN: "👎",
  LAUGH: "😄",
  HOORAY: "🎉",
  CONFUSED: "😕",
  HEART: "❤️",
  ROCKET: "🚀",
  EYES: "👀",
};
export const reactionEmoji = (content: string): string => EMOJI[content] ?? "?";

export function labelStyle(color: string): { background: string; border: string; text: string } {
  const clean = color.replace("#", "");
  const rgb = clean.length === 6 ? [0, 2, 4].map((at) => parseInt(clean.slice(at, at + 2), 16)).join(", ") : "136, 136, 136";
  return {
    background: `rgba(${rgb}, 0.16)`,
    border: `rgba(${rgb}, 0.5)`,
    text: `color-mix(in srgb, rgb(${rgb}) 30%, var(--foreground))`,
  };
}

const AVATAR_COLORS = ["var(--primary)", "var(--ansi-4)", "var(--ansi-2)", "var(--ansi-5)", "var(--ansi-3)", "var(--ansi-6)"];

export function avatarColor(login: string): string {
  let hash = 0;
  for (const ch of login) hash = (31 * hash + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function monogram(login: string): string {
  return (login.match(/[a-z0-9]/i)?.[0] ?? "?").toUpperCase();
}

export type GhPhase = "no-cli" | "signed-out" | "not-github" | "failed";

export function ghPhase(error: unknown): GhPhase {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "unsupported") return "no-cli";
  if (code === "unauthorized") return "signed-out";
  if (code === "not_found") return "not-github";
  return "failed";
}

export type AgentAction = "work" | "review" | "address" | "summarize" | "investigate";

export function agentActions(item: Pick<GithubItem, "kind">): { action: AgentAction; label: string }[] {
  return item.kind === "issues"
    ? [
        { action: "work", label: "Fix this issue" },
        { action: "investigate", label: "Investigate, no changes yet" },
        { action: "summarize", label: "Summarize the discussion" },
      ]
    : [
        { action: "review", label: "Review this pull request" },
        { action: "address", label: "Address the review feedback" },
        { action: "summarize", label: "Summarize it" },
      ];
}

export function agentPrompt(item: Pick<GithubItem, "kind" | "number" | "title" | "url">, action: AgentAction): string {
  const isIssue = item.kind === "issues";
  const cli = isIssue ? "issue" : "pr";
  const head = `${isIssue ? "issue" : "pull request"} #${item.number} “${item.title}” (${item.url})`;
  switch (action) {
    case "work":
      return `Fix GitHub ${head}. Read it with \`gh ${cli} view ${item.number} --comments\` first, then make the change here.`;
    case "investigate":
      return `Investigate GitHub ${head}. Read it with \`gh ${cli} view ${item.number} --comments\` and tell me what it would take. Do not change any files yet.`;
    case "review":
      return `Review GitHub ${head}. Read it with \`gh pr view ${item.number} --comments\` and \`gh pr diff ${item.number}\`, then tell me what you would change. Do not push anything.`;
    case "address":
      return `Address the review feedback on GitHub ${head}. Check it out with \`gh pr checkout ${item.number}\`, read \`gh pr view ${item.number} --comments\`, and make the changes it asks for. Ask me before pushing.`;
    case "summarize":
      return `Summarize the discussion on GitHub ${head}. Read it with \`gh ${cli} view ${item.number} --comments\` and give me the state of play in a few lines.`;
  }
}
