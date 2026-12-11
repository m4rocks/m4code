import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessModelRow } from "@/protocol/HarnessModelRow";

import { HarnessModelsPicker } from "./HarnessModelsPicker";
import { readHarnessModels, writeHarnessModels } from "./harnessApi";

vi.mock("./harnessApi", () => ({
  readHarness: vi.fn(),
  writeHarness: vi.fn(),
  readHarnessModels: vi.fn(),
  writeHarnessModels: vi.fn(),
}));

const rows: HarnessModelRow[] = [
  { id: "opus", name: "Opus", picked: true, offered: true },
  { id: "haiku", name: "Haiku", picked: false, offered: true },
  { id: "gone", name: "gone", picked: true, offered: false },
];

function mockRows(list: HarnessModelRow[]) {
  vi.mocked(readHarnessModels).mockResolvedValue(list);
  vi.mocked(writeHarnessModels).mockResolvedValue(null);
}

function renderPicker(picked: string[] | null, onChanged = vi.fn()) {
  mockRows(rows);
  render(<HarnessModelsPicker harness="claude" name="Claude Code" picked={picked} onChanged={onChanged} />);
  return { onChanged };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HarnessModelsPicker", () => {
  it("lists the models, marks the ones the adapter dropped, and ticks with a check", async () => {
    renderPicker(["opus", "gone"]);
    await screen.findByRole("option", { name: /Opus/ });
    expect(screen.getByText("No longer offered")).toBeDefined();
    expect(screen.getByRole("option", { name: /Opus/ }).getAttribute("data-ticked")).toBe("true");
    expect(screen.getByRole("option", { name: /Haiku/ }).getAttribute("data-ticked")).toBe("false");
  });

  it("ticks and untickes without closing, and writes the list", async () => {
    const { onChanged } = renderPicker(["opus"]);
    fireEvent.click(await screen.findByRole("option", { name: /Haiku/ }));
    await waitFor(() => expect(writeHarnessModels).toHaveBeenCalledWith("claude", ["opus", "haiku"]));
    expect(screen.getByRole("option", { name: /Haiku/ })).toBeDefined();
    fireEvent.click(screen.getByRole("option", { name: /Opus/ }));
    await waitFor(() => expect(writeHarnessModels).toHaveBeenLastCalledWith("claude", ["haiku"]));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("keeps the last ticked model ticked", async () => {
    renderPicker(["opus"]);
    fireEvent.click(await screen.findByRole("option", { name: /Opus/ }));
    expect(writeHarnessModels).not.toHaveBeenCalled();
  });

  it("filters on every word and says when nothing matches", async () => {
    renderPicker(null);
    const search = await screen.findByLabelText("Filter models");
    fireEvent.change(search, { target: { value: "hai" } });
    expect(screen.queryByRole("option", { name: /Opus/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Haiku/ })).toBeDefined();
    fireEvent.change(search, { target: { value: "luna" } });
    expect(screen.getByText("No models match.")).toBeDefined();
  });

  it("says a harness lists its models once it is enabled", async () => {
    mockRows([]);
    render(
      <HarnessModelsPicker harness="claude" name="Claude Code" picked={null} onChanged={vi.fn()} />,
    );
    await screen.findByText("Claude Code lists its models once it is enabled.");
  });
});
