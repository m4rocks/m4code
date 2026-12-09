/**
 * The GitHub pane's rules, apart from its drawing: the list column's filters as one structure, the search text they
 * round-trip through, the row wording, and the colours GitHub's states get. Nothing here touches React, so the tests
 * in `pane.logic.test.ts` are plain functions.
 */

import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubState } from "@/protocol/GithubState";

// ---------------------------------------------------------------------------------------------------- the list query

export type ReviewFilter = "" | "none" | "required" | "approved" | "changes" | "draft" | "ready";
export type ChecksFilter = "" | "success" | "failure" | "pending";
export type SortFilter = "" | "oldest" | "updated" | "least-updated" | "comments" | "least-comments";
export type ValueFilter = "author" | "label" | "assignee" | "milestone";

/**
 * One tab's filters. The four qualifiers travel as their own `github.items` fields; review, checks and sort are
 * search tokens the host passes through, so they live in `search` on the wire and in fields here where the chips
 * can read them.
 */
export interface ListQuery {
  kind: GithubKind;
  state: GithubState;
  /** Free text, minus the tokens the fields above own. */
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
  | { type: "kind"; kind: GithubKind }
  | { type: "state"; state: GithubState }
  /** The search box was committed: everything typed comes back as filters. */
  | { type: "search"; text: string }
  | { type: "filter"; field: ValueFilter; value: string }
  | { type: "review"; value: ReviewFilter }
  | { type: "checks"; value: ChecksFilter }
  | { type: "sort"; value: SortFilter }
  /** Back to `is:{state}` with nothing else, as the Clear button does. */
  | { type: "clear" };

export function listQuery(query: ListQuery, action: QueryAction): ListQuery {
  switch (action.type) {
    case "kind":
      // Each tab keeps its own filters; switching does not rewrite the one that was left.
      return { ...query, kind: action.kind };
    case "state":
      return { ...query, state: action.state };
    case "search":
      return parseQuery(action.text, query);
    case "filter":
      return { ...query, [action.field]: action.value.trim() };
    case "review":
      return { ...query, review: action.value };
    case "checks":
      return { ...query, checks: action.value };
    case "sort":
      return { ...query, sort: action.value };
    case "clear":
      return { ...initialQuery(query.kind), state: query.state };
  }
}

/** Split on whitespace, keeping `label:"two words"` together. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      current += char;
    } else if (/\s/.test(char) && !quoted) {
      if (current !== "") out.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current !== "") out.push(current);
  return out;
}

const unquote = (value: string): string => value.replace(/^"|"$/g, "");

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

const REVIEW_VALUES: Record<string, ReviewFilter> = {
  "review:none": "none",
  "review:required": "required",
  "review:approved": "approved",
  "review:changes_requested": "changes",
  "draft:true": "draft",
  "draft:false": "ready",
};

const CHECKS_VALUES: Record<string, ChecksFilter> = {
  "status:success": "success",
  "status:failure": "failure",
  "status:pending": "pending",
};

const SORT_VALUES: Record<string, SortFilter> = Object.fromEntries(
  Object.entries(SORT_TOKENS).map(([value, token]) => [token, value as SortFilter]),
);

/** The four qualifiers, which `github.items` takes as its own fields. */
function qualifierTokens(query: ListQuery): string[] {
  const out: string[] = [];
  for (const field of ["author", "label", "assignee", "milestone"] as const) {
    const value = query[field].trim();
    if (value !== "") out.push(`${field}:${/\s/.test(value) ? `"${value}"` : value}`);
  }
  return out;
}

/** Review, checks and sort, which ride to the host inside `search`. */
function extraTokens(query: ListQuery): string[] {
  const out: string[] = [];
  if (query.review !== "") out.push(REVIEW_TOKENS[query.review]);
  if (query.checks !== "") out.push(CHECKS_TOKENS[query.checks]);
  if (query.sort !== "") out.push(SORT_TOKENS[query.sort]);
  return out;
}

/** Every token the filters add to the search box. */
function filterTokens(query: ListQuery): string[] {
  return [...qualifierTokens(query), ...extraTokens(query)];
}

/** What the search box shows: the whole query, so nothing filters out of sight. */
export function formatQuery(query: ListQuery): string {
  const parts = [`is:${query.state}`, ...filterTokens(query)];
  const free = query.search.trim();
  if (free !== "") parts.push(free);
  return parts.join(" ");
}

/** Read a search box's text back into the filters. A token nobody knows stays free text, as GitHub would read it. */
export function parseQuery(text: string, query: ListQuery): ListQuery {
  const next: ListQuery = { ...initialQuery(query.kind) };
  const free: string[] = [];
  for (const token of tokens(text.trim())) {
    const lower = token.toLowerCase();
    const colon = lower.indexOf(":");
    const key = colon === -1 ? "" : lower.slice(0, colon);
    const value = colon === -1 ? "" : unquote(token.slice(colon + 1));
    if (lower === "is:open" || lower === "is:closed" || lower === "is:merged") {
      next.state = lower.slice(3) as GithubState;
    } else if (key === "author" || key === "label" || key === "assignee" || key === "milestone") {
      next[key] = value;
    } else if (key === "review" || key === "draft") {
      const review = REVIEW_VALUES[lower];
      if (review === undefined) free.push(token);
      else next.review = review;
    } else if (key === "status") {
      const checks = CHECKS_VALUES[lower];
      if (checks === undefined) free.push(token);
      else next.checks = checks;
    } else if (key === "sort") {
      const sort = SORT_VALUES[lower];
      if (sort === undefined) free.push(token);
      else next.sort = sort;
    } else {
      free.push(token);
    }
  }
  next.search = free.join(" ");
  return next;
}

/** What `github.items` takes, minus the folder every call names. Empty filters are left out, never sent as "". */
export interface ItemsParams {
  kind: GithubKind;
  state: GithubState;
  search?: string;
  author?: string;
  label?: string;
  assignee?: string;
  milestone?: string;
}

/** The `github.items` parameters for these filters. */
export function itemsParams(query: ListQuery): ItemsParams {
  const search = [query.search.trim(), ...extraTokens(query)].filter((part) => part !== "").join(" ");
  const qualifiers: Record<string, string> = {};
  for (const field of ["author", "label", "assignee", "milestone"] as const) {
    const value = query[field].trim();
    if (value !== "") qualifiers[field] = value;
  }
  return { kind: query.kind, state: query.state, ...(search === "" ? {} : { search }), ...qualifiers };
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

const SORT_LABELS: Record<SortFilter, string> = {
  "": "Newest",
  oldest: "Oldest",
  updated: "Recently updated",
  "least-updated": "Least recently updated",
  comments: "Most commented",
  "least-comments": "Least commented",
};

/** The seven chips under the search box, in the order the pane draws them. */
export function chipsOf(query: ListQuery): Chip[] {
  const valued = (id: ValueFilter, name: string): Chip => ({
    id,
    label: query[id] === "" ? name : `${name}: ${query[id]}`,
    active: query[id] !== "",
  });
  const chips: Chip[] = [
    valued("author", "Author"),
    valued("label", "Label"),
    valued("assignee", "Assignee"),
    valued("milestone", "Milestone"),
  ];
  // Review and checks only mean something for a pull request.
  if (query.kind === "pulls") {
    chips.push(
      { id: "review", label: query.review === "" ? "Review" : `Review: ${REVIEW_LABELS[query.review]}`, active: query.review !== "" },
      { id: "checks", label: query.checks === "" ? "Checks" : `Checks: ${CHECKS_LABELS[query.checks]}`, active: query.checks !== "" },
    );
  }
  chips.push({ id: "sort", label: SORT_LABELS[query.sort], active: query.sort !== "" });
  return chips;
}

/** Whether the Clear button has anything to clear, i.e. the query is more than its state token. */
export function hasFilters(query: ListQuery): boolean {
  return filterTokens(query).length > 0 || query.search.trim() !== "";
}

export const SORT_CHOICES: { value: SortFilter; label: string }[] = [
  { value: "", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "updated", label: "Recently updated" },
  { value: "least-updated", label: "Least recently updated" },
  { value: "comments", label: "Most commented" },
  { value: "least-comments", label: "Least commented" },
];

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

// --------------------------------------------------------------------------------------------------------- wording

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** How long ago a GitHub timestamp was, as a list row has room for: now, 1m, 2h, 3d, 5w. */
export function ago(seconds: number, now: number): string {
  const elapsed = Math.max(0, Math.floor(now / 1000) - seconds);
  if (elapsed < MINUTE) return "now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed < WEEK) return `${Math.floor(elapsed / DAY)}d`;
  if (elapsed < 52 * WEEK) return `${Math.floor(elapsed / WEEK)}w`;
  return `${Math.floor(elapsed / (52 * WEEK))}y`;
}

/** An issue counts from when it was opened; a closed or merged one from when it was last touched. */
function rowTimestamp(item: Pick<GithubItem, "state" | "created" | "updated">): number {
  return item.state === "open" ? item.created : item.updated;
}

/** `#482 opened 3h by ana`, the second line of a list row. */
export function rowMeta(item: GithubItem, now: number): string {
  const verb = item.state === "merged" ? "merged" : item.state === "closed" ? "closed" : "opened";
  return `#${item.number} ${verb} ${ago(rowTimestamp(item), now)} by ${item.author}`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** `ana opened 3h · 4 comments`, the line beside the state pill. */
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
  /** The pill's text. */
  pill: string;
}

/** The one place a state becomes an icon and a colour; the list icon and the detail pill share it. */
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

/** `SUCCESS` and its friends, as the colour a check is drawn in. */
export function checkTone(result: string | null | undefined): Tone {
  switch ((result ?? "").toUpperCase()) {
    case "SUCCESS":
    case "NEUTRAL":
    case "SKIPPED":
      return "open";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "CANCELLED":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
      return "closed";
    default:
      return "pending";
  }
}

/** The review verdict a pull request's row shows, when it has one worth a tag. */
export function reviewTag(review: string | null | undefined): { label: string; tone: Tone } | null {
  if (review === "APPROVED") return { label: "Approved", tone: "open" };
  if (review === "CHANGES_REQUESTED") return { label: "Changes", tone: "closed" };
  return null;
}

/** A reviewer's verdict in the metadata card; a name asked for but not answered is pending. */
export function reviewerStyle(state: string): { icon: StateIcon; tone: Tone } {
  switch (state.toUpperCase()) {
    case "APPROVED":
      return { icon: "circle-check", tone: "open" };
    case "CHANGES_REQUESTED":
      return { icon: "circle-slash", tone: "closed" };
    case "REQUESTED":
      return { icon: "circle-dot", tone: "pending" };
    default:
      return { icon: "circle-dot", tone: "neutral" };
  }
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

/** `OWNER` → `Owner`; unknown associations have no badge. */
export function associationBadge(assoc: string): string | null {
  return ASSOCIATIONS[assoc] ?? null;
}

/** `APPROVED` → what a review card says happened. */
export function reviewVerb(state: string): { icon: StateIcon; tone: Tone; verb: string } {
  switch (state.toUpperCase()) {
    case "APPROVED":
      return { icon: "circle-check", tone: "open", verb: "approved these changes" };
    case "CHANGES_REQUESTED":
      return { icon: "circle-slash", tone: "closed", verb: "requested changes" };
    case "DISMISSED":
      return { icon: "circle-dot", tone: "neutral", verb: "had a review dismissed" };
    case "PENDING":
      return { icon: "circle-dot", tone: "pending", verb: "has a pending review" };
    default:
      return { icon: "circle-dot", tone: "neutral", verb: "reviewed" };
  }
}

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

export function reactionEmoji(content: string): string {
  return EMOJI[content] ?? "?";
}

// --------------------------------------------------------------------------------------------------------- colours

export interface LabelStyle {
  background: string;
  border: string;
  text: string;
}

function hexChannels(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [136, 136, 136];
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
}

/** A GitHub label's colour as a pill: a wash for the fill, its own edge, and text lifted enough to read. */
export function labelStyle(color: string): LabelStyle {
  const [r, g, b] = hexChannels(color);
  const lift = (channel: number): number => Math.round(channel + (255 - channel) * 0.45);
  return {
    background: `rgba(${r}, ${g}, ${b}, 0.16)`,
    border: `rgba(${r}, ${g}, ${b}, 0.5)`,
    text: `rgb(${lift(r)}, ${lift(g)}, ${lift(b)})`,
  };
}

const AVATAR_COLORS = ["var(--primary)", "var(--ansi-4)", "var(--ansi-2)", "var(--ansi-5)", "var(--ansi-3)", "var(--ansi-6)"];

/** A stable colour per person, so the same login keeps its tile. */
export function avatarColor(login: string): string {
  let hash = 0;
  for (const char of login) hash = (31 * hash + char.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/** The one letter a monogram tile shows. */
export function monogram(login: string): string {
  const first = [...login].find((char) => /[a-z0-9]/i.test(char));
  return (first ?? "?").toUpperCase();
}

// ------------------------------------------------------------------------------------------------------- the errors

export type GhPhase = "no-cli" | "signed-out" | "not-github" | "failed";

/** Why GitHub could not answer, from the code the host attaches to a `gh` failure. */
export function ghPhase(error: unknown): GhPhase {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "unsupported") return "no-cli";
  if (code === "unauthorized") return "signed-out";
  if (code === "not_found") return "not-github";
  return "failed";
}

/** A failure's sentence. The host's errors are `Error`s, but a plain `{ message }` crosses a realm too. */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(error);
}

// ---------------------------------------------------------------------------------------------------- agent prompts

export type AgentAction = "work" | "review" | "address" | "summarize" | "investigate";

/** The menu "Ask agent" opens, per kind, matching what the action means for that kind. */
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

/**
 * What the agent is asked. Short on purpose: it re-reads the item with `gh`, so the prompt only has to point at it
 * and say what must not happen.
 */
export function agentPrompt(item: Pick<GithubItem, "kind" | "number" | "title" | "url">, action: AgentAction): string {
  const what = item.kind === "issues" ? "issue" : "pull request";
  const head = `${what} #${item.number} “${item.title}” (${item.url})`;
  switch (action) {
    case "work":
      return `Fix GitHub ${head}. Read it with \`gh ${item.kind === "issues" ? "issue" : "pr"} view ${item.number} --comments\` first, then make the change here.`;
    case "investigate":
      return `Investigate GitHub ${head}. Read it with \`gh ${item.kind === "issues" ? "issue" : "pr"} view ${item.number} --comments\` and tell me what it would take. Do not change any files yet.`;
    case "review":
      return `Review GitHub ${head}. Read it with \`gh pr view ${item.number} --comments\` and \`gh pr diff ${item.number}\`, then tell me what you would change. Do not push anything.`;
    case "address":
      return `Address the review feedback on GitHub ${head}. Check it out with \`gh pr checkout ${item.number}\`, read \`gh pr view ${item.number} --comments\`, and make the changes it asks for. Ask me before pushing.`;
    case "summarize":
      return `Summarize the discussion on GitHub ${head}. Read it with \`gh ${item.kind === "issues" ? "issue" : "pr"} view ${item.number} --comments\` and give me the state of play in a few lines.`;
  }
}

// -------------------------------------------------------------------------------------------------------- timeline

/** The commits a conversation holds, in order: the Commits tab draws these. */
export function commitsOf(timeline: GithubEntry[]): { short: string; headline: string; author: string; created: number }[] {
  return timeline.flatMap((entry) => (entry.type === "commit" ? [entry.commit] : []));
}
