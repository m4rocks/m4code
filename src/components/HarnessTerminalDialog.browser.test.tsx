import "@fontsource-variable/geist-mono";
import "@/ui/theme.css";

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { useAppStore } from "@/runtime/store";

import { HarnessTerminalDialog } from "./HarnessTerminalDialog";

/**
 * The sign-in terminal must hand `vibe --setup` enough rows and columns: below its minimums the ratatui TUI prints
 * "Enlarge terminal to continue" and waits. Vibe 3.2.9's floors, from its cli-rust source: 10 columns and 10 rows for
 * the tenant picker, about 11 rows for the option screens even fully shed, laid out for a 70-column panel. This
 * measures what the dialog actually gives xterm in Chromium, at the window sizes the app allows. Measured today:
 * 100x24 at 1280x860 and 93x13 at 800x500. Caveat: in the desktop layout (768px wide and up) at window heights below
 * about 460px inner, the rows fall to the TUI's floor and under (93x9 at 800x420) — kept as is, since those heights
 * are below normal desktop windows.
 */

const { captured } = vi.hoisted(() => ({ captured: { cols: 0, rows: 0 } }));

vi.mock("@/settings/harness/harnessApi", () => ({
  signInHarness: vi.fn(async (_harness: unknown, size: { cols: number; rows: number }) => {
    captured.cols = size.cols;
    captured.rows = size.rows;
    return "terminal-1";
  }),
  installHarness: vi.fn(async () => "terminal-1"),
}));

vi.mock("@/runtime/boot", () => ({ subscribeHostEvents: () => () => {} }));

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(async () => {
  cleanup();
  await page.viewport(1280, 860);
});

/** The cols and rows the dialog's terminal reports at a window of this size. */
async function measure(width: number, height: number): Promise<{ cols: number; rows: number }> {
  await page.viewport(width, height);
  captured.cols = 0;
  captured.rows = 0;
  useAppStore.setState({ status: "open" });
  render(
    <HarnessTerminalDialog
      action={{ harness: "vibe", name: "Mistral Vibe", kind: "signIn" }}
      onClose={() => {}}
      onFinished={() => {}}
    />,
  );
  await waitFor(() => expect(captured.cols).toBeGreaterThan(0), { timeout: 5_000 });
  return { ...captured };
}

describe("HarnessTerminalDialog sizing", () => {
  it("hands vibe --setup a full panel on a desktop window", async () => {
    const { cols, rows } = await measure(1280, 860);
    expect(cols).toBeGreaterThanOrEqual(70);
    expect(rows).toBeGreaterThanOrEqual(20);
  });

  it("keeps the TUI's minimum rows on a small desktop window", async () => {
    // 800 wide stays on the desktop layout; 500 high is a small but ordinary desktop window.
    const { cols, rows } = await measure(800, 500);
    expect(cols).toBeGreaterThanOrEqual(70);
    expect(rows).toBeGreaterThanOrEqual(12);
  });
});
