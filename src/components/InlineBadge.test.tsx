import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import type { InlineReference } from "@/composer/editor/references.logic";
import { HARNESSES, harnessLabel } from "@/lib/harness";
import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";

import { InlineBadge, ReferenceBadge, SessionIcon } from "./InlineBadge";

function thread(id: string, harness: Harness): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: "Fix the parser",
    harness,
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
  };
}

function renderBadge(reference: InlineReference) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ReferenceBadge reference={reference} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({ threads: {} });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ threads: {} });
});

it("draws as an inline link with its icon aligned beside the underlined label", () => {
  const { container } = render(<InlineBadge icon={<span />} label="Fix the parser" title="Fix the parser" />);
  const badge = container.firstElementChild as HTMLElement;
  expect(badge.classList.contains("inline")).toBe(true);
  expect(badge.classList.contains("inline-flex")).toBe(false);
  for (const removed of ["border", "rounded-sm", "px-1.5", "py-px", "text-2sm", "font-medium"]) {
    expect(badge.classList.contains(removed)).toBe(false);
  }
  expect(badge.className).not.toContain("max-w-[280px]");

  const head = badge.firstElementChild as HTMLElement;
  expect(head.classList.contains("whitespace-nowrap")).toBe(true);

  const icon = head.firstElementChild as HTMLElement;
  expect(icon.classList.contains("mr-1")).toBe(true);
  expect(icon.classList.contains("inline-flex")).toBe(true);
  expect(icon.className).toContain("align-[-0.12em]");
  expect(icon.className).toContain("[&_svg]:size-[0.95em]");

  const firstWord = head.lastElementChild as HTMLElement;
  const rest = badge.lastElementChild as HTMLElement;
  expect(badge.textContent).toBe("Fix the parser");
  expect(firstWord.textContent).toBe("Fix");
  expect(firstWord.classList.contains("underline")).toBe(true);
  expect(firstWord.classList.contains("underline-offset-2")).toBe(true);
  expect(rest.textContent).toBe(" the parser");
  expect(rest.classList.contains("underline")).toBe(true);
  expect(rest.classList.contains("underline-offset-2")).toBe(true);
  expect(rest.classList.contains("truncate")).toBe(false);
});

it("shows the selected and interactive link states", () => {
  const { container } = render(
    <InlineBadge icon={<span />} label="Fix the parser" title="Fix the parser" selected onOpen={() => undefined} />,
  );
  const badge = container.firstElementChild as HTMLElement;
  expect(badge.className).toContain("cursor-pointer");
  expect(badge.className).toContain("hover:text-muted-foreground");
  expect(badge.className).toContain("focus-visible:ring-1");
  expect(badge.className).toContain("bg-accent/60");
  expect(badge.className).toContain("ring-ring/40");
  expect(badge.getAttribute("role")).toBe("button");
});

it.each(HARNESSES)("shows the %s harness mark for a known session", (harness) => {
  useAppStore.setState({ threads: { s1: thread("s1", harness) } });
  const { container } = renderBadge({ kind: "session", id: "s1", title: "Fix the parser", device: null });

  expect(screen.getByRole("img", { name: harnessLabel(harness) })).toBeTruthy();
  expect(container.querySelector("svg.lucide-message-square")).toBeNull();
  expect(container.textContent).toBe("Fix the parser");
});

it("falls back to the message square for a session that is not in the store or has an unknown harness", () => {
  const { container } = renderBadge({ kind: "session", id: "missing", title: "Deleted session", device: null });

  expect(container.querySelector("svg.lucide-message-square")).not.toBeNull();
  expect(container.querySelector("svg[aria-label]")).toBeNull();
  expect(container.textContent).toBe("Deleted session");

  const { container: unknown } = render(<SessionIcon harness="future-provider" />);
  expect(unknown.querySelector("svg.lucide-message-square")).not.toBeNull();
  expect(unknown.querySelector("svg[aria-label]")).toBeNull();
});

it("caps the non-wrapping prefix on long unbroken labels so narrow messages can still wrap", () => {
  const long = "a".repeat(60);
  const { container } = render(<InlineBadge icon={<span />} label={long} title={long} />);
  const badge = container.firstElementChild as HTMLElement;
  const head = badge.firstElementChild as HTMLElement;
  const tail = badge.lastElementChild as HTMLElement;
  expect(head.classList.contains("whitespace-nowrap")).toBe(true);
  expect(head.textContent).toBe("a".repeat(12));
  expect(tail.textContent).toBe("a".repeat(48));
});
