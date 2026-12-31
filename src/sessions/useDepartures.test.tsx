import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { SessionThread } from "./sessionList.logic";

const sent = vi.hoisted(() => ({
  calls: [] as { id: string; shelf: string }[],
  landed: new Map<string, () => void>(),
}));

vi.mock("./sendOff", () => ({
  sendOff: (id: string, shelf: string, landed: () => void) => {
    sent.calls.push({ id, shelf });
    sent.landed.set(id, landed);
  },
}));

import { useDepartures } from "./useDepartures";

function thread(id: string, overrides: Partial<SessionThread> = {}): SessionThread {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: `Session ${id}`,
    harness: "claude",
    status: "idle",
    createdAt: 1,
    lastActivity: 1,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    position: null,
    ...overrides,
  };
}

function Live({ threads }: { threads: Record<string, SessionThread> }) {
  const rows = useDepartures(threads, 0).filter((row) => row.closedAt === null);
  return (
    <div>
      {rows.map((row) => (
        <span key={row.id} data-row={row.id}>{row.title}</span>
      ))}
    </div>
  );
}

beforeEach(() => {
  sent.calls.length = 0;
  sent.landed.clear();
});

afterEach(cleanup);

it("keeps a leaving row as the same DOM element until its send-off lands", () => {
  const view = render(<Live threads={{ a: thread("a") }} />);
  const row = document.querySelector('[data-row="a"]')!;

  view.rerender(<Live threads={{ a: thread("a", { closedAt: 100 }) }} />);
  expect(document.querySelector('[data-row="a"]')).toBe(row);
  expect(sent.calls).toEqual([{ id: "a", shelf: "closed" }]);

  act(() => sent.landed.get("a")!());
  expect(document.querySelector('[data-row="a"]')).toBeNull();
});
