import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

function renderPicker(picked: string[] | null, onClose = vi.fn(), onChanged = vi.fn()) {
  mockRows(rows);
  render(
    <HarnessModelsPicker
      harness="claude"
      name="Claude Code"
      picked={picked}
      onClose={onClose}
      onChanged={onChanged}
    />,
  );
  return { onClose, onChanged };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HarnessModelsPicker", () => {
  it("lists the models, marks the ones the adapter dropped, and ticks with a check", async () => {
    renderPicker(["opus", "gone"]);
    await screen.findByRole("button", { name: /Opus/ });
    expect(screen.getByText("No longer offered")).toBeDefined();
    expect(screen.getByRole("button", { name: /Opus/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Haiku/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("ticks and untickes without closing, and writes the list", async () => {
    const { onChanged } = renderPicker(["opus"]);
    fireEvent.click(await screen.findByRole("button", { name: /Haiku/ }));
    await waitFor(() => expect(writeHarnessModels).toHaveBeenCalledWith("claude", ["opus", "haiku"]));
    expect(screen.getByRole("button", { name: /Haiku/ })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Opus/ }));
    await waitFor(() => expect(writeHarnessModels).toHaveBeenLastCalledWith("claude", ["haiku"]));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("keeps the last ticked model ticked", async () => {
    renderPicker(["opus"]);
    fireEvent.click(await screen.findByRole("button", { name: /Opus/ }));
    expect(writeHarnessModels).not.toHaveBeenCalled();
  });

  it("filters on every word and says when nothing matches", async () => {
    renderPicker(null);
    const search = await screen.findByRole("textbox", { name: "Filter models" });
    fireEvent.change(search, { target: { value: "hai" } });
    expect(screen.queryByRole("button", { name: /Opus/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Haiku/ })).toBeDefined();
    fireEvent.change(search, { target: { value: "luna" } });
    expect(screen.getByText("No models match.")).toBeDefined();
  });

  it("says a harness lists its models once it is enabled", async () => {
    mockRows([]);
    render(
      <HarnessModelsPicker harness="claude" name="Claude Code" picked={null} onClose={vi.fn()} onChanged={vi.fn()} />,
    );
    await screen.findByText("Claude Code lists its models once it is enabled.");
  });

  it("closes on Escape without closing anything else", async () => {
    const { onClose } = renderPicker(null);
    const search = await screen.findByRole("textbox", { name: "Filter models" });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
