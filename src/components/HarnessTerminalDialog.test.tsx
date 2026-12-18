import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "@/runtime/store";

import { HarnessTerminalDialog } from "./HarnessTerminalDialog";

vi.mock("@/terminal/TerminalSurface", () => ({
  TerminalSurface: ({
    open,
    onOpen,
    onExit,
  }: {
    open: (size: { cols: number; rows: number }) => Promise<string>;
    onOpen?: () => void;
    onExit?: (code: number | null | "disconnected") => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => {
          void open({ cols: 80, rows: 24 }).then(() => {
            onOpen?.();
            onExit?.(0);
          });
        }}
      >
        Simulate complete
      </button>
    </div>
  ),
}));

vi.mock("@/settings/harness/harnessApi", () => ({
  installHarness: vi.fn().mockResolvedValue({ terminalId: "term-1", command: "npm install -g @openai/codex" }),
  signInHarness: vi.fn().mockResolvedValue({ terminalId: "term-2", command: "codex login" }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HarnessTerminalDialog", () => {
  it("offers Sign in right after an install succeeds", async () => {
    useAppStore.setState({ status: "open" });
    const onNextAction = vi.fn();
    const onFinished = vi.fn();
    const onClose = vi.fn();

    render(
      <HarnessTerminalDialog
        action={{ harness: "codex", name: "Codex", kind: "install" }}
        onClose={onClose}
        onFinished={onFinished}
        onNextAction={onNextAction}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Simulate complete" }));
    expect(await screen.findByText("Codex installed.")).toBeTruthy();
    expect(onFinished).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(onNextAction).toHaveBeenCalledWith({ harness: "codex", name: "Codex", kind: "signIn" });
  });
});
