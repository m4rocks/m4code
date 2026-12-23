import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPage } from "@/protocol/GithubPage";

import { GithubList } from "./GithubList";
import { initialQuery, type ListQuery } from "./pane.logic";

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
    labels: [
      { id: "L_1", name: "ui", color: "#0e8a16" },
      { id: "L_2", name: "editor", color: "#1d76db" },
    ],
    assignees: [{ id: "U_1", login: "ana" }],
    milestone: null,
    review: "APPROVED",
    checks: "SUCCESS",
    head: "feature/breadcrumb",
    base: "main",
    ...overrides,
  };
}

function page(items: GithubItem[] = [], overrides: Partial<GithubPage> = {}): GithubPage {
  return { items, total: items.length, open: items.length, closed: 0, next: null, ...overrides };
}

function renderList({
  query = initialQuery("pulls"),
  data,
  loading = false,
  error = null,
  issuesEnabled = true,
  onLoadMore,
  onOpen = () => undefined,
}: {
  query?: ListQuery;
  data?: GithubPage;
  loading?: boolean;
  error?: unknown;
  issuesEnabled?: boolean | null;
  onLoadMore?: () => void;
  onOpen?: (item: GithubItem) => void;
} = {}) {
  return render(
    <GithubList
      query={query}
      page={data}
      loading={loading}
      error={error}
      selected={null}
      issuesEnabled={issuesEnabled}
      now={now}
      onAction={() => undefined}
      onLoadMore={onLoadMore}
      onOpen={onOpen}
    />,
  );
}

afterEach(() => cleanup());

describe("GithubList", () => {
  it("offers the next page without losing the current rows", () => {
    const onLoadMore = vi.fn();
    renderList({ data: page([item()], { total: 32, next: "cursor" }), onLoadMore });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(onLoadMore).toHaveBeenCalledOnce();
    expect(screen.getByText("Showing 1 of 32")).toBeDefined();
  });

  it("cancels a search without closing the pane on Escape", () => {
    renderList();
    const escape = vi.fn();
    document.addEventListener("keydown", escape, { once: true });
    const input = screen.getByLabelText("Search issues and pull requests") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(input, { key: "Escape" });
    document.removeEventListener("keydown", escape);
    expect(input.value).toBe("is:open");
    expect(escape).not.toHaveBeenCalled();
  });

  it("shows the state the query is in, so a filter is never invisible", () => {
    renderList();
    expect((screen.getByLabelText("Search issues and pull requests") as HTMLInputElement).value).toBe("is:open");
    expect(screen.getByRole("button", { name: "Open", pressed: true })).toBeDefined();
    expect(screen.getByRole("button", { name: "Closed", pressed: false })).toBeDefined();
  });

  it("keeps active filters and sort visible when the filter controls collapse", () => {
    renderList({ query: { ...initialQuery("pulls"), author: "ana" } });
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(screen.queryByText("Review")).toBeNull();
    fireEvent.click(toggle);
    for (const name of ["Label", "Assignee", "Milestone", "Review", "Checks"]) {
      expect(screen.getByText(name)).toBeDefined();
    }
    fireEvent.click(toggle);
    expect(screen.queryByText("Review")).toBeNull();
    expect(screen.getByText("Author: ana")).toBeDefined();
    expect(screen.getByText("Newest")).toBeDefined();
    expect(screen.getByText("Clear")).toBeDefined();
  });

  it("draws a row with the state, the title, the meta line and the labels", () => {
    renderList({ data: page([item()]) });
    expect(screen.getByText("Keep long titles inside the panel")).toBeDefined();
    expect(screen.getByText("#482 opened 3h ago by ana")).toBeDefined();
    expect(screen.getByText("ui")).toBeDefined();
    expect(screen.getByText("editor")).toBeDefined();
    expect(screen.getByText("Approved")).toBeDefined();
    expect(screen.getByText("4")).toBeDefined();
  });

  it("says which search came up empty, per tab", () => {
    renderList({ data: page() });
    expect(screen.getByText("No pull requests match this search.")).toBeDefined();

    cleanup();
    renderList({ query: initialQuery("issues"), data: page() });
    expect(screen.getByText("No issues match this search.")).toBeDefined();
  });

  it("says so when a repository has its issues turned off", () => {
    renderList({ query: initialQuery("issues"), data: page(), issuesEnabled: false });
    expect(screen.getByText("Issues are turned off for this repository.")).toBeDefined();
  });

  it("shows the reason GitHub could not answer, not an empty list", () => {
    renderList({ data: undefined, error: { code: "unsupported", message: "GitHub needs the `gh` command, which is not installed." } });
    expect(screen.getByText("Could not load")).toBeDefined();
    expect(screen.getByText("GitHub needs the `gh` command, which is not installed.")).toBeDefined();
    expect(screen.queryByText("No pull requests match this search.")).toBeNull();
  });

  it("keeps the rows it had when a refresh fails, with the reason above them", () => {
    renderList({ data: page([item()]), error: new Error("rate limited") });
    expect(screen.getByText("Keep long titles inside the panel")).toBeDefined();
    expect(screen.getByText("rate limited")).toBeDefined();
  });

  it("hands the row it was clicked on to the detail column", () => {
    const onOpen = vi.fn();
    const row = item();
    renderList({ data: page([row]), onOpen });
    fireEvent.click(screen.getByText("Keep long titles inside the panel"));
    expect(onOpen).toHaveBeenCalledWith(row);
  });

  it("counts results and says how many of them are on screen", () => {
    const { unmount } = renderList({ data: page([item()], { total: 41, next: "cursor-2" }) });
    expect(screen.getByText("Showing 1 of 41")).toBeDefined();
    unmount();
    renderList({ data: page([item()], { total: 1 }) });
    expect(screen.getByText("1 result")).toBeDefined();
  });
});
