import { describe, expect, it } from "vite-plus/test";

import type { GithubItem } from "@/protocol/GithubItem";

import {
  agentActions,
  agentPrompt,
  ago,
  associationBadge,
  avatarColor,
  checkTone,
  chipsOf,
  commitsOf,
  formatQuery,
  ghPhase,
  hasFilters,
  initialQuery,
  itemsParams,
  labelStyle,
  listQuery,
  monogram,
  openedLine,
  parseQuery,
  plural,
  reviewTag,
  reviewerStyle,
  reviewVerb,
  rowMeta,
  stateStyle,
  type ListQuery,
} from "./pane.logic";

const now = Date.UTC(2026, 0, 10, 12, 0, 0);

function item(overrides: Partial<GithubItem> = {}): GithubItem {
  return {
    kind: "pulls",
    id: "P_1",
    number: 482,
    title: "Keep long titles inside the panel",
    state: "open",
    notPlanned: false,
    draft: false,
    url: "https://github.com/o/r/pull/482",
    author: "ana",
    created: now / 1000 - 3 * 3600,
    updated: now / 1000 - 3600,
    comments: 4,
    labels: [],
    assignees: [],
    milestone: null,
    review: null,
    checks: null,
    head: "feature/breadcrumb",
    base: "main",
    ...overrides,
  };
}

describe("the list query", () => {
  it("starts on open items with nothing else", () => {
    const query = initialQuery("issues");
    expect(formatQuery(query)).toBe("is:open");
    expect(hasFilters(query)).toBe(false);
  });

  it("keeps the state when the filters are cleared", () => {
    let query = initialQuery("pulls");
    query = listQuery(query, { type: "state", state: "closed" });
    query = listQuery(query, { type: "filter", field: "author", value: " @me " });
    query = listQuery(query, { type: "review", value: "approved" });
    expect(formatQuery(query)).toBe("is:closed author:@me review:approved");
    expect(hasFilters(query)).toBe(true);

    const cleared = listQuery(query, { type: "clear" });
    expect(formatQuery(cleared)).toBe("is:closed");
    expect(hasFilters(cleared)).toBe(false);
  });

  it("switches tab without touching the filters of the tab that was left", () => {
    const query = initialQuery("issues");
    expect(listQuery(query, { type: "kind", kind: "pulls" })).toMatchObject({ kind: "pulls", state: "open" });
  });

  it("reads a committed search box back into the filters", () => {
    const query = parseQuery('is:closed label:"good first issue" author:@me review:changes_requested status:failure sort:updated-desc crash', initialQuery("pulls"));
    expect(query).toMatchObject({
      state: "closed",
      label: "good first issue",
      author: "@me",
      review: "changes",
      checks: "failure",
      sort: "updated",
      search: "crash",
    });
    expect(formatQuery(query)).toBe(
      'is:closed author:@me label:"good first issue" review:changes_requested status:failure sort:updated-desc crash',
    );
  });

  it("keeps a token nobody knows as free text, as GitHub would read it", () => {
    const query = parseQuery("is:pr in:title breadcrumbs", initialQuery("issues"));
    expect(query.state).toBe("open");
    expect(query.search).toBe("is:pr in:title breadcrumbs");
  });

  it("quotes a value with spaces inside it", () => {
    const query = listQuery(initialQuery("issues"), { type: "filter", field: "milestone", value: "v 1.0" });
    expect(formatQuery(query)).toBe('is:open milestone:"v 1.0"');
    expect(itemsParams(query).milestone).toBe("v 1.0");
  });

  it("sends the qualifiers as fields and the rest as search", () => {
    let query = initialQuery("pulls");
    query = listQuery(query, { type: "filter", field: "label", value: "ui" });
    query = listQuery(query, { type: "filter", field: "assignee", value: "sol" });
    query = listQuery(query, { type: "checks", value: "pending" });
    query = listQuery(query, { type: "sort", value: "oldest" });
    query = listQuery(query, { type: "search", text: `${formatQuery(query)} breadcrumb` });

    expect(itemsParams(query)).toEqual({
      kind: "pulls",
      state: "open",
      label: "ui",
      assignee: "sol",
      search: "breadcrumb status:pending sort:created-asc",
    });
  });

  it("leaves empty filters out of the request entirely", () => {
    expect(itemsParams(initialQuery("issues"))).toEqual({ kind: "issues", state: "open" });
  });
});

describe("the chips", () => {
  it("are six for issues and seven for pull requests, sort last", () => {
    expect(chipsOf(initialQuery("issues")).map((chip) => chip.id)).toEqual([
      "author",
      "label",
      "assignee",
      "milestone",
      "sort",
    ]);
    expect(chipsOf(initialQuery("pulls")).map((chip) => chip.id)).toEqual([
      "author",
      "label",
      "assignee",
      "milestone",
      "review",
      "checks",
      "sort",
    ]);
  });

  it("idle with the bare names, and Newest for the default sort", () => {
    const chips = chipsOf(initialQuery("pulls"));
    expect(chips.map((chip) => chip.label)).toEqual([
      "Author",
      "Label",
      "Assignee",
      "Milestone",
      "Review",
      "Checks",
      "Newest",
    ]);
    expect(chips.every((chip) => !chip.active)).toBe(true);
  });

  it("still name themselves once they filter, and still say Newest for the default", () => {
    let query: ListQuery = initialQuery("pulls");
    query = listQuery(query, { type: "filter", field: "author", value: "ana" });
    query = listQuery(query, { type: "review", value: "changes" });
    query = listQuery(query, { type: "checks", value: "failure" });
    query = listQuery(query, { type: "sort", value: "oldest" });

    expect(chipsOf(query).map((chip) => [chip.label, chip.active])).toEqual([
      ["Author: ana", true],
      ["Label", false],
      ["Assignee", false],
      ["Milestone", false],
      ["Review: Changes requested", true],
      ["Checks: Failing", true],
      ["Oldest", true],
    ]);
  });
});

describe("row and header wording", () => {
  it("counts ago in the compact form a row has room for", () => {
    const seconds = now / 1000;
    expect(ago(seconds, now)).toBe("now");
    expect(ago(seconds - 90, now)).toBe("1m");
    expect(ago(seconds - 3 * 3600, now)).toBe("3h");
    expect(ago(seconds - 2 * 86_400, now)).toBe("2d");
    expect(ago(seconds - 5 * 7 * 86_400, now)).toBe("5w");
    expect(ago(seconds + 500, now)).toBe("now");
  });

  it("says opened, closed or merged with the author", () => {
    expect(rowMeta(item(), now)).toBe("#482 opened 3h by ana");
    expect(rowMeta(item({ state: "merged", updated: now / 1000 - 2 * 86_400 }), now)).toBe("#482 merged 2d by ana");
    expect(rowMeta(item({ state: "closed", updated: now / 1000 - 3600 }), now)).toBe("#482 closed 1h by ana");
  });

  it("counts comments in the detail line", () => {
    expect(openedLine(item(), now)).toBe("ana opened 3h · 4 comments");
    expect(openedLine(item({ comments: 1 }), now)).toBe("ana opened 3h · 1 comment");
    expect(plural(0, "comment")).toBe("0 comments");
  });
});

describe("the state styles", () => {
  it("covers all seven cases of the old pane", () => {
    expect(stateStyle(item({ kind: "issues", state: "open" }))).toEqual({ icon: "circle-dot", tone: "open", pill: "Open" });
    expect(stateStyle(item({ kind: "issues", state: "closed", notPlanned: true }))).toEqual({
      icon: "circle-slash",
      tone: "neutral",
      pill: "Not planned",
    });
    expect(stateStyle(item({ kind: "issues", state: "closed" }))).toEqual({ icon: "circle-check", tone: "merged", pill: "Closed" });
    expect(stateStyle(item({ state: "merged" }))).toEqual({ icon: "git-merge", tone: "merged", pill: "Merged" });
    expect(stateStyle(item({ state: "closed" }))).toEqual({ icon: "git-pull-request-closed", tone: "closed", pill: "Closed" });
    expect(stateStyle(item({ draft: true }))).toEqual({ icon: "git-pull-request-draft", tone: "neutral", pill: "Draft" });
    expect(stateStyle(item())).toEqual({ icon: "git-pull-request", tone: "open", pill: "Open" });
  });

  it("colours checks by their result", () => {
    expect(checkTone("SUCCESS")).toBe("open");
    expect(checkTone("SKIPPED")).toBe("open");
    expect(checkTone("FAILURE")).toBe("closed");
    expect(checkTone("TIMED_OUT")).toBe("closed");
    expect(checkTone("PENDING")).toBe("pending");
    expect(checkTone(null)).toBe("pending");
  });

  it("tags a review only when it has a verdict worth a tag", () => {
    expect(reviewTag("APPROVED")).toEqual({ label: "Approved", tone: "open" });
    expect(reviewTag("CHANGES_REQUESTED")).toEqual({ label: "Changes", tone: "closed" });
    expect(reviewTag("REVIEW_REQUIRED")).toBeNull();
    expect(reviewTag(null)).toBeNull();
  });

  it("draws reviewers and reviews by what they decided", () => {
    expect(reviewerStyle("APPROVED")).toEqual({ icon: "circle-check", tone: "open" });
    expect(reviewerStyle("CHANGES_REQUESTED")).toEqual({ icon: "circle-slash", tone: "closed" });
    expect(reviewerStyle("REQUESTED")).toEqual({ icon: "circle-dot", tone: "pending" });
    expect(reviewVerb("APPROVED").verb).toBe("approved these changes");
    expect(reviewVerb("CHANGES_REQUESTED").verb).toBe("requested changes");
    expect(reviewVerb("PENDING").verb).toBe("has a pending review");
    expect(reviewVerb("COMMENTED").verb).toBe("reviewed");
  });

  it("names known associations only", () => {
    expect(associationBadge("MEMBER")).toBe("Member");
    expect(associationBadge("FIRST_TIME_CONTRIBUTOR")).toBe("First-time contributor");
    expect(associationBadge("NONE")).toBeNull();
  });
});

describe("the colours", () => {
  it("washes a label's colour and lifts its text", () => {
    expect(labelStyle("#d73a4a")).toEqual({
      background: "rgba(215, 58, 74, 0.16)",
      border: "rgba(215, 58, 74, 0.5)",
      text: "rgb(233, 147, 155)",
    });
  });

  it("falls back to grey for a colour it cannot read", () => {
    expect(labelStyle("nope")).toEqual({ background: "rgba(136, 136, 136, 0.16)", border: "rgba(136, 136, 136, 0.5)", text: "rgb(190, 190, 190)" });
  });

  it("gives a login a stable tile and one letter", () => {
    expect(avatarColor("ana")).toBe(avatarColor("ana"));
    expect(monogram("ana")).toBe("A");
    expect(monogram("_x")).toBe("X");
    expect(monogram("")).toBe("?");
  });
});

describe("GitHub's failures", () => {
  it("becomes the screen a client can draw", () => {
    expect(ghPhase({ code: "unsupported" })).toBe("no-cli");
    expect(ghPhase({ code: "unauthorized" })).toBe("signed-out");
    expect(ghPhase({ code: "not_found" })).toBe("not-github");
    expect(ghPhase({ code: "failed" })).toBe("failed");
    expect(ghPhase(new Error("boom"))).toBe("failed");
    expect(ghPhase(null)).toBe("failed");
  });
});

describe("asking an agent", () => {
  it("offers what the kind can be asked", () => {
    expect(agentActions(item({ kind: "issues" })).map((entry) => entry.action)).toEqual(["work", "investigate", "summarize"]);
    expect(agentActions(item()).map((entry) => entry.action)).toEqual(["review", "address", "summarize"]);
  });

  it("names the item, its number and its url, and says what not to do", () => {
    const prompt = agentPrompt(item(), "review");
    expect(prompt).toContain("#482");
    expect(prompt).toContain("https://github.com/o/r/pull/482");
    expect(prompt).toContain("gh pr diff 482");
    expect(prompt).toContain("Do not push anything");
    expect(agentPrompt(item({ kind: "issues", number: 12 }), "investigate")).toContain("Do not change any files yet");
    expect(agentPrompt(item({ kind: "issues", number: 12 }), "work")).toContain("gh issue view 12 --comments");
  });
});

describe("the commits tab", () => {
  it("takes the commits out of the timeline in order", () => {
    const timeline = [
      { type: "event" as const, event: { actor: "ana", what: "added", label: null, created: 1 } },
      { type: "commit" as const, commit: { short: "a1c4e84", headline: "First", author: "ana", created: 2 } },
      { type: "commit" as const, commit: { short: "b2d5f95", headline: "Second", author: "mario", created: 3 } },
    ];
    expect(commitsOf(timeline).map((commit) => commit.short)).toEqual(["a1c4e84", "b2d5f95"]);
    expect(commitsOf([])).toEqual([]);
  });
});
