import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "@/runtime/store";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

const highlights = vi.hoisted(() => ({
  calls: 0,
  resolvers: [] as ((html: string) => void)[],
  cached: null as string | null,
}));

vi.mock("./highlight", () => ({
  getCachedHighlight: () => highlights.cached,
  highlightCode: (_code: string, _language: string, _theme: string, _signal: AbortSignal, cacheResult = true) => {
    highlights.calls += 1;
    return new Promise<string>((resolve) =>
      highlights.resolvers.push((html) => {
        if (cacheResult) highlights.cached = html;
        resolve(html);
      }),
    );
  },
}));

import { ChatMarkdown } from "./ChatMarkdown";

beforeEach(() => {
  useAppStore.setState({ threads: {} });
  highlights.calls = 0;
  highlights.resolvers.length = 0;
  highlights.cached = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useAppStore.setState({ threads: {} });
});

function renderMarkdown(text: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChatMarkdown text={text} />
    </QueryClientProvider>,
  );
}

it("shows a site's favicon for external links and falls back to the link icon", () => {
  const { container, rerender } = render(<ChatMarkdown text="[docs](https://example.com/docs)" />);
  const img = container.querySelector("img");
  if (img === null) throw new Error("expected a favicon image");
  expect(img.getAttribute("src")).toBe("https://www.google.com/s2/favicons?domain=example.com&sz=32");
  expect(img.getAttribute("alt")).toBe("");
  expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(img.parentElement?.classList.contains("whitespace-nowrap")).toBe(true);
  expect(img.parentElement?.textContent).toBe("docs");
  expect(container.querySelector("svg.lucide-link")).toBeNull();

  fireEvent.error(img);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("svg.lucide-link")).toBeTruthy();

  rerender(<ChatMarkdown text="[mail](mailto:me@example.com)" />);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("svg.lucide-link")).toBeTruthy();

  rerender(<ChatMarkdown text="[file](/tmp/a.ts)" />);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("svg.lucide-file-code")).toBeTruthy();
});

it("renders session, file, and symbol references as inline links in agent messages while leaving @mentions alone", () => {
  useAppStore.setState({
    threads: {
      s1: {
        id: "s1",
        projectId: null,
        cwd: "/work/app",
        title: "Investigate GitHub issue #171",
        harness: "claude",
        model: null,
        effort: null,
        permission: null,
        status: "idle",
        statusReason: null,
        createdAt: 0,
        lastActivity: 0,
        lastVisitedAt: null,
        snoozedUntil: null,
        pinnedAt: null,
        closedAt: null,
        position: null,
        parentId: null,
        side: false,
        worktree: null,
        tokens: 0,
        costUsd: null,
        context: null,
        native: false,
      } satisfies ThreadSummary,
    },
  });

  const { container } = renderMarkdown(
    'See the m4code session "Investigate GitHub issue #171" (id s1; read it with read_code_session), @src/a.ts:12, `Foo` (@src/a.ts:5), and ping @alice.',
  );

  expect(screen.getByRole("img", { name: "Claude Code" })).toBeTruthy();
  expect(container.querySelector("svg.lucide-file-code")).toBeTruthy();
  expect(container.querySelector("svg.lucide-braces")).toBeTruthy();
  expect(container.textContent).toContain("@alice");
});

it("ignores malformed m4ref links, scoped npm packages, and tilde-fenced code blocks", () => {
  const { container } = renderMarkdown(
    [
      "Bad ref: [x](m4ref:%7B%22kind%22%3A%22file%22%7D) and [y](m4ref:42) and [z](m4ref:%7B%22kind%22%3A%22unknown%22%7D).",
      "",
      "Install @tanstack/react-query and @types/node.",
      "",
      "~~~sh",
      "cat @src/example.ts",
      "~~~",
    ].join("\n"),
  );

  expect(container.querySelector("svg.lucide-file-code")).toBeNull();
  expect(container.textContent).toContain("@tanstack/react-query");
  expect(container.textContent).toContain("@types/node");
  expect(container.querySelector("pre")?.textContent).toContain("cat @src/example.ts");
  expect(container.querySelector("pre")?.textContent).not.toContain("m4ref:");
});

it("stops re-highlighting a streaming block once its current code has colors", async () => {
  vi.useFakeTimers();
  const view = render(<ChatMarkdown text={"```ts\nconst x = 1\n```"} streaming />);
  expect(highlights.calls).toBe(1);
  await act(async () => {
    highlights.resolvers.shift()!("<pre><b>const x = 1</b></pre>");
  });
  expect(view.container.querySelector("b")?.textContent).toBe("const x = 1");
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  expect(highlights.calls).toBe(1);

  view.rerender(<ChatMarkdown text={"```ts\nconst x = 1 + 2\n```"} streaming />);
  await act(async () => {
    vi.advanceTimersByTime(180);
  });
  expect(highlights.calls).toBe(2);
});

it("runs and caches the final highlight once streaming ends", async () => {
  const view = render(<ChatMarkdown text={"```ts\nconst x = 1\n```"} streaming />);
  expect(highlights.calls).toBe(1);
  await act(async () => {
    highlights.resolvers.shift()!("<pre><b>const x = 1</b></pre>");
  });
  expect(highlights.calls).toBe(1);

  view.rerender(<ChatMarkdown text={"```ts\nconst x = 1\n```"} />);
  expect(highlights.calls).toBe(2);
  await act(async () => {
    highlights.resolvers.shift()!("<pre><strong>const x = 1</strong></pre>");
  });
  expect(view.container.querySelector("strong")?.textContent).toBe("const x = 1");
  expect(highlights.cached).toBe("<pre><strong>const x = 1</strong></pre>");
  expect(highlights.calls).toBe(2);
});
