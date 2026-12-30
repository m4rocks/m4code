import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPage } from "@/protocol/GithubPage";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { GithubView } from "./GithubView";

const client = vi.hoisted(() => ({
  githubRepo: vi.fn(),
  githubItems: vi.fn(),
  githubDetail: vi.fn(),
  githubChoices: vi.fn(() => Promise.resolve({ labels: [], people: [], milestones: [] })),
  githubChange: vi.fn((..._args: unknown[]) => Promise.resolve(null)),
  githubCreateIssue: vi.fn(() => Promise.resolve(8)),
  githubCheckout: vi.fn(() => Promise.resolve("feature")),
}));

vi.mock("./client", () => client);

const now = Date.UTC(2026, 0, 10, 12, 0, 0);

const issue: GithubItem = {
  kind: "issues",
  id: "I_1",
  number: 7,
  title: "Crash on open",
  state: "open",
  notPlanned: false,
  draft: false,
  url: "https://github.com/o/r/issues/7",
  author: "ana",
  created: now / 1000 - 3600,
  updated: now / 1000 - 1800,
  comments: 2,
  labels: [],
  assignees: [],
  milestone: null,
  review: null,
  checks: null,
  head: "",
  base: "",
};

const repo: GithubRepo = {
  repo: { owner: "o", name: "r", url: "https://github.com/o/r", host: null },
  info: {
    id: "R_1",
    private: false,
    viewer: "ana",
    permission: "ADMIN",
    issuesEnabled: true,
    allowMerge: true,
    allowSquash: true,
    allowRebase: true,
    deleteBranchOnMerge: false,
    allowAutoMerge: false,
    defaultBranch: "main",
    canTriage: true,
    canWrite: true,
  },
  branch: "main",
};

function page(overrides: Partial<GithubPage> = {}): GithubPage {
  return { items: [issue], total: 1, open: 1, closed: 0, next: null, ...overrides };
}

function comment(id: string, body: string): GithubDetail["timeline"][number] {
  return {
    type: "comment",
    comment: { id, author: "bo", assoc: "MEMBER", body, created: now / 1000 - 60, edited: false, canEdit: false, canDelete: false, reactions: [] },
  };
}

function detail(overrides: Partial<GithubDetail> = {}): GithubDetail {
  return {
    item: issue,
    body: "It crashes on open.",
    assoc: "OWNER",
    edited: false,
    locked: false,
    mine: false,
    canUpdate: true,
    canClose: true,
    canReopen: true,
    reactions: [],
    timeline: [comment("C_1", "first page comment")],
    next: null,
    pr: null,
    files: [],
    ...overrides,
  };
}

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

beforeEach(() => {
  client.githubRepo.mockReset().mockResolvedValue(repo);
  client.githubItems.mockReset().mockResolvedValue(page());
  client.githubChange.mockClear();
  client.githubDetail.mockReset().mockImplementation((_cwd: string, _n: number, _h: unknown, _r: unknown, after?: string) =>
    Promise.resolve(
      after === "cursor-1"
        ? detail({ timeline: [comment("C_2", "second page comment")], next: null })
        : detail({ next: "cursor-1" }),
    ),
  );
  useSelection.setState({ threadId: null });
  useAppStore.setState({
    threads: {},
    details: {},
    projects: [],
    environments: {},
    primaryHostId: null,
    activeSessionHostId: null,
    threadHosts: {},
    projectHosts: {},
  });
  useShellLayout.setState({ split: { kind: "github", cwd: "/work/app" } });
});

afterEach(() => {
  history.replaceState(null, "");
  cleanup();
  vi.restoreAllMocks();
});

function draw() {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queries}>
      <GithubView />
    </QueryClientProvider>,
  );
}

describe("GithubView", () => {
  it("loads later timeline pages on demand, so a long conversation loses nothing", async () => {
    draw();
    fireEvent.click(await screen.findByRole("button", { name: /Crash on open/ }));

    // The first page ends with a cursor: the conversation offers to load the next one.
    expect(await screen.findByText("first page comment")).toBeTruthy();
    const more = screen.getByRole("button", { name: "Load more" });
    fireEvent.click(more);

    await waitFor(() => expect(client.githubDetail).toHaveBeenCalledWith("/work/app", 7, null, null, "cursor-1"));
    expect(await screen.findByText("second page comment")).toBeTruthy();
    // Both pages read as one conversation, and no cursor is left.
    expect(screen.getByText("first page comment")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("keeps the detail open when Escape is pressed inside the comment editor", async () => {
    draw();
    fireEvent.click(await screen.findByRole("button", { name: /Crash on open/ }));
    const editor = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(editor, { target: { value: "unsent draft" } });

    fireEvent.keyDown(editor, { key: "Escape" });
    // The draft and the detail survive; only Escape outside a field steps back.
    expect(screen.getByRole("textbox", { name: "Add a comment" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Add a comment" }) as HTMLTextAreaElement).value).toBe("unsent draft");
    expect(screen.getByText(/Crash on open/)).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("button", { name: "Refresh" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull());
    expect(screen.getByRole("button", { name: /Crash on open/ })).toBeTruthy();
  });

  it("closes with the comment that was written, and only once it was posted", async () => {
    draw();
    fireEvent.click(await screen.findByRole("button", { name: /Crash on open/ }));
    const editor = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(editor, { target: { value: "Fixed in 1.0" } });
    const close = async () => {
      fireEvent.pointerDown(screen.getByRole("button", { name: "Close" }), { button: 0, pointerType: "mouse" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Comment and close as not planned" }));
    };

    client.githubChange.mockRejectedValueOnce(new Error("offline"));
    await close();
    await waitFor(() => expect(client.githubChange).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole("button", { name: "Close" }) as HTMLButtonElement).disabled).toBe(false));
    expect((editor as HTMLTextAreaElement).value).toBe("Fixed in 1.0");
    expect(client.githubChange).toHaveBeenCalledTimes(1);

    await close();
    await waitFor(() => expect(client.githubChange).toHaveBeenCalledTimes(3));
    expect(client.githubChange.mock.calls.slice(1).map((call) => call[2])).toEqual([
      { type: "comment", body: "Fixed in 1.0" },
      { type: "close", notPlanned: true },
    ]);
    expect((editor as HTMLTextAreaElement).value).toBe("");
  });

  it("opens the issue it created", async () => {
    draw();
    await screen.findByRole("button", { name: /Crash on open/ });
    fireEvent.click(screen.getByRole("button", { name: "New issue" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), { target: { value: " Badge stays " } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(client.githubCreateIssue).toHaveBeenCalledWith("/work/app", "Badge stays", "", null, null));
    await waitFor(() => expect(client.githubDetail).toHaveBeenCalledWith("/work/app", 8, null, null, undefined));
  });
});

describe("mobile back", () => {
  beforeEach(() => {
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const match = media(query);
      if (query === NARROW_QUERY) Object.defineProperty(match, "matches", { value: true });
      return match;
    });
  });

  it.each([false, true])("returns to the list before leaving the pane (loading: %s)", async (loading) => {
    if (loading) {
      client.githubDetail.mockReturnValue(new Promise(() => {}));
      useShellLayout.setState({ split: { kind: "github", cwd: "/work/app", item: { pull: false, number: 7 } } });
    }
    draw();
    if (!loading) fireEvent.click(await screen.findByRole("button", { name: /Crash on open/ }));
    await screen.findByText(loading ? "Loading #7…" : "first page comment");
    expect(history.state?.m4codeSheet).toBeTruthy();
    history.replaceState(null, "");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(await screen.findByRole("button", { name: /Crash on open/ })).toBeTruthy();
    expect(screen.queryByText("first page comment")).toBeNull();
    expect(screen.queryByText("Loading #7…")).toBeNull();
  });
});
