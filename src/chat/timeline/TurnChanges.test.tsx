import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useEditor } from "@/editor/editorStore";
import type { FileDiff } from "@/protocol/FileDiff";

import { TurnChanges } from "./TurnChanges";

const checkpointDiff = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, checkpointDiff } };
});

const file = (path: string, old: string | null, text: string | null): FileDiff => ({ path, oldPath: null, old, new: text, binary: false });

function draw(files: FileDiff[]) {
  checkpointDiff.mockResolvedValue(files);
  const client = new QueryClient();
  return render(<QueryClientProvider client={client}><TurnChanges threadId="t1" ordinal={3} /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  useEditor.setState({ tabs: [], active: 0 });
});

it("lists what the turn changed and opens the review of that turn", async () => {
  draw([file("src/a.ts", "one\n", "one\ntwo\n"), file("b.ts", "x\n", null)]);
  expect(await screen.findByText("2 files changed")).toBeTruthy();
  expect(screen.getAllByText("+1")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  expect(useEditor.getState().tabs).toEqual([{ kind: "checkpoint", threadId: "t1", ordinal: 3 }]);
});

it("names the first files of a large change and counts the rest", async () => {
  draw(Array.from({ length: 8 }, (_, at) => file(`f${at}.ts`, null, "x\n")));
  expect(await screen.findByText("and 3 more")).toBeTruthy();
  expect(screen.queryByText("f5.ts")).toBeNull();
});

it("draws nothing for a turn that changed no file", async () => {
  const { container } = draw([]);
  await waitFor(() => expect(checkpointDiff).toHaveBeenCalled());
  expect(container.innerHTML).toBe("");
});
