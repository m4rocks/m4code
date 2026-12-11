import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";

const gitDiff = vi.fn<() => Promise<FileDiff[]>>();

vi.mock("@/runtime/api", () => ({
  api: {
    gitDiff: () => gitDiff(),
    checkpointDiff: () => gitDiff(),
  },
}));

const { DiffTab } = await import("./DiffTab");

afterEach(cleanup);

const files: FileDiff[] = [
  { path: "src/a.ts", oldPath: null, old: "one\ntwo\n", new: "one\nTWO\nthree\n", binary: false },
  { path: "assets/logo.png", oldPath: null, old: null, new: null, binary: true },
];

describe("DiffTab", () => {
  it("lists the changed files with their counts", async () => {
    gitDiff.mockResolvedValue(files);
    render(<DiffTab tab={{ kind: "diff", cwd: "/repo" }} />);

    // Only the per-file headers carry `aria-expanded`; the file list repeats the names.
    const headers = await screen.findAllByRole("button", { expanded: true });
    expect(headers).toHaveLength(2);
    expect(within(headers[0]).getByText("a.ts")).toBeTruthy();
    expect(within(headers[0]).getByText("+2")).toBeTruthy();
    expect(within(headers[0]).getByText("−1")).toBeTruthy();
    expect(within(headers[1]).getByText("binary")).toBeTruthy();
    expect(screen.getByText("2 files")).toBeTruthy();
    expect(screen.getByText("Binary file, so there is nothing to compare.")).toBeTruthy();
  });

  it("folds a file from its header", async () => {
    gitDiff.mockResolvedValue(files);
    render(<DiffTab tab={{ kind: "diff", cwd: "/repo" }} />);

    const [header] = await screen.findAllByRole("button", { expanded: true });
    fireEvent.click(header);
    await waitFor(() => expect(header.getAttribute("aria-expanded")).toBe("false"));
  });

  it("says when there is nothing staged", async () => {
    gitDiff.mockResolvedValue([]);
    render(<DiffTab tab={{ kind: "diff", cwd: "/repo", staged: true }} />);
    expect(await screen.findByText("Nothing staged.")).toBeTruthy();
  });

  it("shows the host's failure", async () => {
    gitDiff.mockRejectedValue(new Error("git is not installed"));
    render(<DiffTab tab={{ kind: "checkpoint", threadId: "t1", ordinal: 2 }} />);
    expect(await screen.findByText(/git is not installed/)).toBeTruthy();
  });
});
