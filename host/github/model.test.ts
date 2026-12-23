import { describe, expect, it } from "vite-plus/test";

import * as model from "./model.ts";

describe("github model", () => {
  it("reads title and whether it is open, closed or merged", () => {
    expect(model.parseStatus({ title: "Fix it", state: "open" })).toEqual(["Fix it", "open"]);
    expect(model.parseStatus({ title: "Fix it", state: "closed", pull_request: { merged_at: null } })).toEqual(["Fix it", "closed"]);
    const merged = { title: "Fix it", state: "closed", pull_request: { merged_at: "2026-10-01T10:00:00Z" } };
    expect(model.parseStatus(merged)).toEqual(["Fix it", "merged"]);
    expect(model.parseStatus({ message: "Not Found" })).toBeNull();
  });

  it("calls a closed pull request that was merged merged", () => {
    const item = { __typename: "PullRequest", number: 1, state: "CLOSED", merged: true };
    expect(model.parseItem(item)?.state).toBe("merged");
    expect(model.parseItem({ ...item, merged: false })?.state).toBe("closed");
  });

  it("replaces the state in place", () => {
    const q = 'is:open label:bug label:"good first issue" author:me crash';
    expect(model.setState(q, "closed")).toBe('is:closed label:bug label:"good first issue" author:me crash');
    expect([model.stateOf(q), model.stateOf("crash")]).toEqual(["open", null]);
    expect([model.quote("a b"), model.quote("ab")]).toEqual(['"a b"', "ab"]);
  });

  it("scopes and sorts a search", () => {
    expect(model.scoped("a/b", "issues", " is:open ")).toBe("repo:a/b is:issue is:open sort:created-desc");
    expect(model.scoped("a/b", "pulls", "sort:updated-desc")).toBe("repo:a/b is:pr sort:updated-desc");
  });

  it("numbers diff lines", () => {
    const lines = model.parseDiff("@@ -10,3 +10,4 @@ fn x\n a\n-b\n+c\n+d\n e\n\\ No newline at end of file");
    expect(lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ["hunk", null, null], ["ctx", 10, 10], ["del", 11, null], ["add", null, 11], ["add", null, 12], ["ctx", 12, 13],
    ]);
    const [file] = model.parseFiles([{ filename: "a", status: "added", additions: 1, deletions: 0 }]);
    expect(file).toEqual({ path: "a", status: "added", additions: 1, deletions: 0, lines: [], noPatch: true });
  });

  it("parses a list page of issues and pulls", () => {
    const data = {
      open: { issueCount: 2 },
      closed: { issueCount: 5 },
      search: {
        issueCount: 2,
        pageInfo: { hasNextPage: true, endCursor: "abc" },
        nodes: [
          { __typename: "Issue", id: "I1", number: 7, title: "Crash", state: "CLOSED", stateReason: "NOT_PLANNED", url: "u",
            createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", author: null, comments: { totalCount: 3 },
            labels: { nodes: [{ id: "L", name: "bug", color: "d73a4a" }] }, assignees: { nodes: [{ login: "me" }] }, milestone: null },
          { __typename: "PullRequest", id: "P1", number: 8, title: "Fix", state: "MERGED", isDraft: false, merged: true, url: "u",
            createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", author: { login: "bob" }, comments: { totalCount: 0 },
            reviewDecision: "APPROVED", labels: { nodes: [] }, assignees: { nodes: [] }, headRefName: "fix", baseRefName: "main",
            milestone: null, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } },
          null,
          { __typename: "Repository" },
        ],
      },
    };
    const page = model.parsePage(data);
    expect([page.total, page.open, page.closed, page.next]).toEqual([2, 2, 5, "abc"]);
    expect(page.items).toHaveLength(2);
    const [issue, pull] = page.items;
    expect(issue).toMatchObject({ kind: "issues", state: "closed", notPlanned: true, author: "ghost", created: 1767225600 });
    expect(issue!.labels[0]!.color).toBe("#d73a4a");
    expect(pull).toMatchObject({ kind: "pulls", state: "merged", review: "APPROVED", checks: "SUCCESS", head: "fix" });
  });

  it("a draft pull request and a milestone come through as the column draws them", () => {
    const draft = model.parseItem({
      __typename: "PullRequest", id: "P2", number: 9, title: "WIP", state: "OPEN", isDraft: true, url: "u",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", author: null, comments: { totalCount: 0 },
      reviewDecision: null, labels: { nodes: [] }, assignees: { nodes: [] }, headRefName: "wip", baseRefName: "main",
      milestone: { id: "M", title: "1.0" }, commits: { nodes: [] },
    });
    expect(draft).toMatchObject({ kind: "pulls", state: "open", draft: true, milestone: { title: "1.0" }, base: "main", checks: null });
  });

  it("list rows carry everything the column draws", () => {
    const page = model.parsePage({
      open: { issueCount: 2 }, closed: { issueCount: 5 },
      search: { issueCount: 2, pageInfo: { hasNextPage: true, endCursor: "cursor-2" }, nodes: [
        { __typename: "Issue", id: "I_1", number: 7, title: "Crash on open", state: "CLOSED", stateReason: "NOT_PLANNED",
          url: "https://github.com/o/r/issues/7", createdAt: "2026-01-01T10:00:00Z", updatedAt: "2026-01-02T10:00:00Z",
          author: { login: "ana" }, comments: { totalCount: 3 },
          labels: { nodes: [{ id: "L_1", name: "bug", color: "d73a4a" }] },
          assignees: { nodes: [{ id: "U_1", login: "mario" }] }, milestone: { id: "M_1", title: "1.0" } },
        { __typename: "PullRequest", id: "P_1", number: 482, title: "Breadcrumbs", state: "OPEN", isDraft: true, merged: false,
          url: "https://github.com/o/r/pull/482", createdAt: "2026-01-01T10:00:00Z", updatedAt: "2026-01-03T10:00:00Z",
          author: { login: "ana" }, comments: { totalCount: 0 }, reviewDecision: "APPROVED", labels: { nodes: [] },
          assignees: { nodes: [] }, milestone: null, headRefName: "feature/breadcrumb", baseRefName: "main",
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } },
        null, { __typename: "Repository" },
      ] },
    });
    expect([page.total, page.open, page.closed, page.next]).toEqual([2, 2, 5, "cursor-2"]);
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      kind: "issues", state: "closed", notPlanned: true, draft: false, author: "ana", comments: 3,
      created: 1767261600, milestone: { title: "1.0" },
    });
    expect(page.items[0]!.labels[0]!.color).toBe("#d73a4a");
    expect(page.items[0]!.assignees[0]).toMatchObject({ login: "mario" });
    expect(page.items[1]).toMatchObject({
      kind: "pulls", state: "open", draft: true, review: "APPROVED", checks: "SUCCESS",
      head: "feature/breadcrumb", base: "main", milestone: null,
    });
  });

  it("skips unknown timeline events", () => {
    const at = "2026-01-01T00:00:00Z";
    const entries = model.parseTimeline(
      { nodes: [
        { __typename: "MentionedEvent" },
        { __typename: "LabeledEvent", createdAt: at, actor: { login: "a" }, label: { name: "bug", color: "zz" } },
        { __typename: "IssueComment", id: "C", body: "hi", createdAt: at, lastEditedAt: null, viewerCanUpdate: true,
          viewerCanDelete: true, authorAssociation: "OWNER", author: { login: "a" },
          reactionGroups: [{ content: "HEART", viewerHasReacted: true, reactors: { totalCount: 2 } }] },
        null,
      ] },
      new Map(),
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ type: "event", event: { what: "added", label: { name: "bug", color: "#888888" } } });
    expect(entries[1]).toMatchObject({ type: "comment", comment: { edited: false, reactions: [{ count: 2, mine: true }] } });
  });

  it("hangs a thread on the comment that started it", () => {
    const detail = model.parseDetail({ repository: { issueOrPullRequest: {
      __typename: "PullRequest", number: 8, state: "OPEN", headRef: null, viewerCanClose: true,
      reviewThreads: { nodes: [{ id: "T", isResolved: true, viewerCanResolve: false, viewerCanUnresolve: true, viewerCanReply: true,
        comments: { nodes: [{ id: "C1" }] } }] },
      timelineItems: { nodes: [{ __typename: "PullRequestReview", state: "COMMENTED", comments: { nodes: [
        { id: "C1", body: "why", path: "a.rs", replyTo: null },
        { id: "C2", body: "because", path: "a.rs", replyTo: { id: "C1" } },
      ] } }] },
    } } })!;
    expect([detail.canClose, detail.canReopen, detail.pr!.headExists]).toEqual([true, false, false]);
    const review = detail.timeline[0]!;
    if (review.type !== "review") throw new Error("not a review");
    const [root, reply] = review.review.comments;
    expect(root!.thread).toEqual({ id: "T", resolved: true, canResolve: true, canReply: true });
    expect([reply!.replyTo, reply!.thread]).toEqual(["C1", null]);
    expect(model.parseDetail({ repository: null })).toBeNull();
  });
});
