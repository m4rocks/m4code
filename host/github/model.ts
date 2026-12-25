/**
 * What the GitHub pane shows, parsed out of `gh` / GraphQL answers by hand: the unions in a timeline have dozens of
 * event types, and anything unknown must simply be skipped rather than fail the whole page. No UI in here.
 */
import type { GithubChoices } from "@/protocol/GithubChoices";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubFile } from "@/protocol/GithubFile";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubLabel } from "@/protocol/GithubLabel";
import type { GithubLine } from "@/protocol/GithubLine";
import type { GithubMilestone } from "@/protocol/GithubMilestone";
import type { GithubPage } from "@/protocol/GithubPage";
import type { GithubPr } from "@/protocol/GithubPr";
import type { GithubReaction } from "@/protocol/GithubReaction";
import type { GithubRepoInfo } from "@/protocol/GithubRepoInfo";
import type { GithubState } from "@/protocol/GithubState";
import type { GithubThread } from "@/protocol/GithubThread";
import type { GithubUser } from "@/protocol/GithubUser";

/** A field of unknown JSON; null when there is none. */
export function get(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== "object" || at === null || Array.isArray(at) || !Object.hasOwn(at, key)) return null;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const text = (v: unknown) => str(v) ?? "";
const yes = (v: unknown) => v === true;
const whole = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const count = (v: unknown) => (whole(v) ?? 0) >>> 0;
const nodes = (v: unknown) => list(get(v, "nodes")).filter((n) => n !== null);

const RFC3339 = /^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/;

/** Unix seconds of an RFC 3339 time; 0 when it is not one. */
export function parseTs(s: string): number {
  const at = RFC3339.test(s) ? Date.parse(s) : NaN;
  return Number.isNaN(at) ? 0 : Math.floor(at / 1000);
}

const timeOf = (v: unknown) => parseTs(text(v));

/** "ghost" is what GitHub itself calls a deleted account. */
const login = (v: unknown) => str(get(v, "login")) ?? "ghost";

/** `#rrggbb` out of the hex digits GitHub answers with; grey when they are not a colour. */
function parseLabel(v: unknown): GithubLabel {
  const hex = text(get(v, "color")).replace(/^#+/, "");
  const parsed = /^\+?[0-9a-fA-F]+$/.test(hex) ? parseInt(hex, 16) : NaN;
  const color = parsed <= 0xffffffff ? parsed : 0x888888;
  return { id: text(get(v, "id")), name: text(get(v, "name")), color: `#${color.toString(16).padStart(6, "0")}` };
}

const parseUser = (v: unknown): GithubUser => ({ id: text(get(v, "id")), login: login(v) });

const parseMilestone = (v: unknown): GithubMilestone => ({
  id: text(get(v, "id")),
  number: count(get(v, "number")),
  title: text(get(v, "title")),
});

export function parseChoices(data: unknown): GithubChoices {
  const r = get(data, "repository");
  return {
    labels: nodes(get(r, "labels")).map(parseLabel),
    people: nodes(get(r, "assignableUsers")).map(parseUser),
    milestones: nodes(get(r, "milestones")).map(parseMilestone),
  };
}

/** The threads of a pull request, by the comment that starts each. */
function parseThreads(v: unknown): Map<string, GithubThread> {
  return new Map(
    nodes(v).flatMap((t): [string, GithubThread][] => {
      const first = nodes(get(t, "comments"))[0];
      if (first === undefined) return [];
      const resolved = yes(get(t, "isResolved"));
      const canResolve = yes(get(t, resolved ? "viewerCanUnresolve" : "viewerCanResolve"));
      return [[text(get(first, "id")), { id: text(get(t, "id")), resolved, canResolve, canReply: yes(get(t, "viewerCanReply")) }]];
    }),
  );
}

/** The cursor of the page after this one, when there is one. */
const nextPage = (v: unknown) => (yes(get(v, "pageInfo", "hasNextPage")) ? text(get(v, "pageInfo", "endCursor")) : null);

/** Quote a qualifier value when it has spaces. */
export function quote(v: string): string {
  return /\p{White_Space}/u.test(v) ? `"${v}"` : v;
}

const parseReactions = (v: unknown): GithubReaction[] =>
  list(v).map((g) => ({
    content: text(get(g, "content")),
    count: count(get(g, "reactors", "totalCount")),
    mine: yes(get(g, "viewerHasReacted")),
  }));

export function parseItem(v: unknown): GithubItem | null {
  const typename = get(v, "__typename");
  const kind: GithubKind | null = typename === "Issue" ? "issues" : typename === "PullRequest" ? "pulls" : null;
  const raw = str(get(v, "state"));
  const number = whole(get(v, "number"));
  if (kind === null || raw === null || number === null) return null;
  const merged = yes(get(v, "merged"));
  const state: GithubState = raw === "OPEN" ? "open" : merged || raw === "MERGED" ? "merged" : "closed";
  const milestone = get(v, "milestone");
  const commit = nodes(get(v, "commits"))[0];
  return {
    kind,
    id: text(get(v, "id")),
    number: number >>> 0,
    title: text(get(v, "title")),
    state,
    notPlanned: get(v, "stateReason") === "NOT_PLANNED",
    draft: yes(get(v, "isDraft")),
    url: text(get(v, "url")),
    author: login(get(v, "author")),
    created: timeOf(get(v, "createdAt")),
    updated: timeOf(get(v, "updatedAt")),
    comments: count(get(v, "comments", "totalCount")),
    labels: nodes(get(v, "labels")).map(parseLabel),
    assignees: nodes(get(v, "assignees")).map(parseUser),
    milestone: isObject(milestone) ? parseMilestone(milestone) : null,
    review: str(get(v, "reviewDecision")),
    checks: str(get(commit, "commit", "statusCheckRollup", "state")),
    head: text(get(v, "headRefName")),
    base: text(get(v, "baseRefName")),
  };
}

/** Title and state out of REST `repos/{owner}/{name}/issues/{number}`, which answers for pull requests too. */
export function parseStatus(v: unknown): [string, GithubState] | null {
  const title = str(get(v, "title"));
  const raw = str(get(v, "state"));
  if (title === null || raw === null) return null;
  return [title, raw === "open" ? "open" : get(v, "pull_request", "merged_at") !== null ? "merged" : "closed"];
}

export function parsePage(data: unknown): GithubPage {
  const s = get(data, "search");
  return {
    items: list(get(s, "nodes")).flatMap((node) => parseItem(node) ?? []),
    total: whole(get(s, "issueCount")) ?? 0,
    open: whole(get(data, "open", "issueCount")) ?? 0,
    closed: whole(get(data, "closed", "issueCount")) ?? 0,
    next: nextPage(s),
  };
}

export function parseRepo(data: unknown): GithubRepoInfo | null {
  const r = get(data, "repository");
  if (r === null) return null;
  const flag = (key: string) => yes(get(r, key));
  const permission = text(get(r, "viewerPermission"));
  const canWrite = ["ADMIN", "MAINTAIN", "WRITE"].includes(permission);
  return {
    id: text(get(r, "id")),
    private: flag("isPrivate"),
    viewer: text(get(data, "viewer", "login")),
    canTriage: canWrite || permission === "TRIAGE",
    canWrite,
    permission,
    issuesEnabled: flag("hasIssuesEnabled"),
    allowMerge: flag("mergeCommitAllowed"),
    allowSquash: flag("squashMergeAllowed"),
    allowRebase: flag("rebaseMergeAllowed"),
    deleteBranchOnMerge: flag("deleteBranchOnMerge"),
    allowAutoMerge: flag("autoMergeAllowed"),
    defaultBranch: text(get(r, "defaultBranchRef", "name")),
  };
}

const reviewer = (v: unknown) => str(get(v, "login")) ?? str(get(v, "name")) ?? "someone";

const event = (v: unknown, what: string, label: GithubLabel | null = null): GithubEntry => ({
  type: "event",
  event: { actor: login(get(v, "actor")), what, label, created: timeOf(get(v, "createdAt")) },
});

function entry(n: unknown, threads: ReadonlyMap<string, GithubThread>): GithubEntry | null {
  const field = (...path: string[]) => text(get(n, ...path));
  // The query names no id for these, so the label carries an empty one.
  const label = () => parseLabel(get(n, "label"));
  const created = () => timeOf(get(n, "createdAt"));
  switch (get(n, "__typename")) {
    case "IssueComment":
      return {
        type: "comment",
        comment: {
          id: field("id"),
          author: login(get(n, "author")),
          assoc: field("authorAssociation"),
          body: field("body"),
          created: created(),
          edited: get(n, "lastEditedAt") !== null,
          canEdit: yes(get(n, "viewerCanUpdate")),
          canDelete: yes(get(n, "viewerCanDelete")),
          reactions: parseReactions(get(n, "reactionGroups")),
        },
      };
    case "LabeledEvent":
      return event(n, "added", label());
    case "UnlabeledEvent":
      return event(n, "removed", label());
    case "AssignedEvent": {
      const who = login(get(n, "assignee"));
      return event(n, who === login(get(n, "actor")) ? "self-assigned this" : `assigned ${who}`);
    }
    case "UnassignedEvent":
      return event(n, `unassigned ${login(get(n, "assignee"))}`);
    case "ClosedEvent":
      return event(n, "closed this");
    case "ReopenedEvent":
      return event(n, "reopened this");
    case "RenamedTitleEvent":
      return event(n, `renamed this from “${field("previousTitle")}” to “${field("currentTitle")}”`);
    case "MilestonedEvent":
      return event(n, `added this to the ${field("milestoneTitle")} milestone`);
    case "DemilestonedEvent":
      return event(n, `removed this from the ${field("milestoneTitle")} milestone`);
    case "LockedEvent":
      return event(n, "locked the conversation");
    case "UnlockedEvent":
      return event(n, "unlocked the conversation");
    case "CrossReferencedEvent": {
      const source = get(n, "source");
      const where = text(get(source, "repository", "nameWithOwner"));
      return event(n, `mentioned this in ${where}#${JSON.stringify(get(source, "number"))} ${text(get(source, "title"))}`);
    }
    case "MergedEvent":
      return event(n, `merged this into ${field("mergeRefName")}`);
    case "ReadyForReviewEvent":
      return event(n, "marked this as ready for review");
    case "ConvertToDraftEvent":
      return event(n, "marked this as a draft");
    case "ReviewRequestedEvent":
      return event(n, `requested a review from ${reviewer(get(n, "requestedReviewer"))}`);
    case "ReviewRequestRemovedEvent":
      return event(n, `removed the review request for ${reviewer(get(n, "requestedReviewer"))}`);
    case "HeadRefDeletedEvent":
      return event(n, `deleted the ${field("headRefName")} branch`);
    case "HeadRefForcePushedEvent":
      return event(n, "force-pushed the branch");
    case "ReviewDismissedEvent":
      return event(n, "dismissed a review");
    case "PullRequestCommit":
      return {
        type: "commit",
        commit: {
          short: field("commit", "abbreviatedOid"),
          headline: field("commit", "messageHeadline"),
          author: str(get(n, "commit", "author", "user", "login")) ?? str(get(n, "commit", "author", "name")) ?? "someone",
          created: timeOf(get(n, "commit", "committedDate")),
        },
      };
    case "PullRequestReview":
      return {
        type: "review",
        review: {
          author: login(get(n, "author")),
          state: field("state"),
          body: field("body"),
          created: created(),
          comments: nodes(get(n, "comments")).map((c) => {
            const id = str(get(c, "id"));
            const line = whole(get(c, "line")) ?? whole(get(c, "originalLine"));
            return {
              id: id ?? "",
              replyTo: str(get(c, "replyTo", "id")),
              thread: (id === null ? null : threads.get(id)) ?? null,
              author: login(get(c, "author")),
              created: timeOf(get(c, "createdAt")),
              body: text(get(c, "body")),
              path: text(get(c, "path")),
              line: line === null ? null : line >>> 0,
              hunk: text(get(c, "diffHunk")),
              outdated: yes(get(c, "outdated")),
            };
          }),
        },
      };
    default:
      return null;
  }
}

export function parseTimeline(v: unknown, threads: ReadonlyMap<string, GithubThread>): GithubEntry[] {
  return nodes(v).flatMap((n) => entry(n, threads) ?? []);
}

function parsePr(v: unknown, last: unknown): GithubPr {
  const auto = get(v, "autoMergeRequest");
  return {
    mergedBy: str(get(v, "mergedBy", "login")),
    mergeable: text(get(v, "mergeable")),
    mergeState: text(get(v, "mergeStateStatus")),
    headOid: text(get(v, "headRefOid")),
    headRepo: text(get(v, "headRepository", "nameWithOwner")),
    crossRepo: yes(get(v, "isCrossRepository")),
    headExists: isObject(get(v, "headRef")),
    canDeleteBranch: yes(get(v, "viewerCanDeleteHeadRef")),
    canUpdateBranch: yes(get(v, "viewerCanUpdateBranch")),
    additions: count(get(v, "additions")),
    deletions: count(get(v, "deletions")),
    files: count(get(v, "changedFiles")),
    commits: count(get(v, "commitCount", "totalCount")),
    requested: nodes(get(v, "reviewRequests")).map((r) => reviewer(get(r, "requestedReviewer"))),
    reviews: nodes(get(v, "latestOpinionatedReviews")).map((r) => ({ who: login(get(r, "author")), state: text(get(r, "state")) })),
    checks: nodes(get(last, "statusCheckRollup", "contexts")).map((k) =>
      get(k, "__typename") === "CheckRun"
        ? {
            name: text(get(k, "name")),
            // Unfinished runs have no conclusion yet.
            result: get(k, "status") === "COMPLETED" ? text(get(k, "conclusion")) : "PENDING",
            url: text(get(k, "detailsUrl")),
          }
        : { name: text(get(k, "context")), result: text(get(k, "state")), url: text(get(k, "targetUrl")) },
    ),
    autoMerge: isObject(auto) ? { who: text(get(auto, "enabledBy", "login")), method: text(get(auto, "mergeMethod")) } : null,
    canAdminMerge: yes(get(v, "viewerCanMergeAsAdmin")),
    canAutoMerge: yes(get(v, "viewerCanEnableAutoMerge")),
  };
}

/** The files come from REST (`parseFiles`), so they are empty here. */
export function parseDetail(data: unknown): GithubDetail | null {
  const v = get(data, "repository", "issueOrPullRequest");
  const item = parseItem(v);
  if (item === null) return null;
  // Checks come from the last commit on a pull request (the list query shape differs from the detail one).
  const last = get(nodes(get(v, "lastCommit"))[0], "commit");
  const t = get(v, "timelineItems");
  return {
    item: { ...item, checks: str(get(last, "statusCheckRollup", "state")) },
    body: text(get(v, "body")),
    assoc: text(get(v, "authorAssociation")),
    edited: get(v, "lastEditedAt") !== null,
    locked: yes(get(v, "locked")),
    mine: yes(get(v, "viewerDidAuthor")),
    canUpdate: yes(get(v, "viewerCanUpdate")),
    canClose: yes(get(v, "viewerCanClose")),
    canReopen: yes(get(v, "viewerCanReopen")),
    reactions: parseReactions(get(v, "reactionGroups")),
    timeline: parseTimeline(t, parseThreads(get(v, "reviewThreads"))),
    next: nextPage(t),
    pr: item.kind === "pulls" ? parsePr(v, last) : null,
    files: [],
  };
}

export function parseDiff(patch: string): GithubLine[] {
  let old = 0;
  let next = 0;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const out: GithubLine[] = [];
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("@@")) {
      // @@ -a,b +c,d @@ context
      const parts = line.slice(2).split(/\s+/);
      const number = (marker: string) => {
        const n = parts.find((part) => part.startsWith(marker))?.slice(1).split(",")[0];
        return n !== undefined && /^\+?\d+$/.test(n) ? Number(n) : 1;
      };
      [old, next] = [number("-"), number("+")];
      out.push({ kind: "hunk", old: null, new: null, text: line });
    } else if (line.startsWith("+")) {
      out.push({ kind: "add", old: null, new: next++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", old: old++, new: null, text: line.slice(1) });
    } else if (!line.startsWith("\\")) {
      // Not "\ No newline at end of file".
      out.push({ kind: "ctx", old: old++, new: next++, text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  return out;
}

export function parseFiles(files: readonly unknown[]): GithubFile[] {
  return files.map((f) => ({
    path: text(get(f, "filename")),
    status: text(get(f, "status")),
    additions: count(get(f, "additions")),
    deletions: count(get(f, "deletions")),
    lines: parseDiff(text(get(f, "patch"))),
    noPatch: get(f, "patch") === null,
  }));
}

// ------------------------------------------------------------------------------------------------ search query

/** Split a search query into tokens, keeping `label:"two words"` together. */
export function tokens(q: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const c of q) {
    if (c === '"') quoted = !quoted;
    if (!quoted && /\p{White_Space}/u.test(c)) {
      if (current !== "") out.push(current);
      current = "";
    } else current += c;
  }
  if (current !== "") out.push(current);
  return out;
}

const STATES = ["is:open", "is:closed", "is:merged"];

/** The state words of a query: `is:open`, `is:closed`, `is:merged`. */
export function setState(q: string, state: string): string {
  return [`is:${state}`, ...tokens(q).filter((t) => !STATES.includes(t))].join(" ");
}

export function stateOf(q: string): string | null {
  return tokens(q).find((t) => STATES.includes(t))?.slice("is:".length) ?? null;
}

/** The full GitHub search for a repository: scope qualifiers plus what the user typed. */
export function scoped(repo: string, kind: GithubKind, raw: string): string {
  const what = kind === "issues" ? "is:issue" : "is:pr";
  const q = raw.trim();
  // Without an explicit sort GitHub ranks by best match, which is wrong for a plain list.
  return `repo:${repo} ${what} ${q}${q.includes("sort:") ? "" : " sort:created-desc"}`;
}
