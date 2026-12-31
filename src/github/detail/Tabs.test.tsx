import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { GithubLine } from "@/protocol/GithubLine";

import { Files } from "./Tabs";

const openItem = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("./actions", () => ({ useOpenItem: () => openItem.current }));
vi.mock("./Conversation", () => ({
  CommitRow: () => null,
  PathName: ({ path }: { path: string }) => <span>{path}</span>,
}));

afterEach(cleanup);

it("shows how many lines the next click will actually add", () => {
  const lines: GithubLine[] = Array.from({ length: 900 }, (_, at) => ({
    kind: "ctx",
    old: at + 1,
    new: at + 1,
    text: `line ${at + 1}`,
  }));
  openItem.current = {
    detail: {
      item: { state: "open", number: 1 },
      pr: null,
      files: [{ path: "a.ts", status: "modified", additions: 1, deletions: 0, lines, noPatch: false }],
    },
    repo: { repo: { url: "https://github.com/o/r" }, info: { canWrite: false } },
    openUrl: vi.fn(),
  };
  render(<Files />);
  fireEvent.click(screen.getByText("a.ts"));

  const first = screen.getByRole("button", { name: "Show 400 more lines" });
  fireEvent.click(first);
  expect(screen.getByRole("button", { name: "Show 100 more lines" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show 100 more lines" }));
  expect(screen.queryByRole("button", { name: /more line/ })).toBeNull();
});
