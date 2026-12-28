import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentState } from "@/runtime/store";
import { useAppStore } from "@/runtime/store";

import { AccessConflictNotice, AccessConflictToasts } from "./AccessConflictNotice";

const mocks = vi.hoisted(() => ({
  conflicts: [] as { firstId: string; secondId: string }[],
  settleAccess: vi.fn<(trustedId: string, otherId: string) => void>(),
  removeFromNetwork: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
  runCommand: vi.fn<(id: string) => void>(),
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/runtime/network", () => ({
  useAccessConflicts: () => mocks.conflicts,
  settleAccess: (trustedId: string, otherId: string) => mocks.settleAccess(trustedId, otherId),
  removeFromNetwork: (hostId: string) => mocks.removeFromNetwork(hostId),
}));

vi.mock("@/shell/commands/registry", () => ({
  runCommand: (id: string) => mocks.runCommand(id),
}));

vi.mock("sonner", () => ({
  toast: {
    warning: (...args: unknown[]) => mocks.warning(...args),
    success: (...args: unknown[]) => mocks.success(...args),
    error: (...args: unknown[]) => mocks.error(...args),
  },
}));

function env(id: string, name: string): EnvironmentState {
  return {
    id,
    name,
    url: "",
    address: null,
    isLocal: false,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    access: "full",
  };
}

beforeEach(() => {
  mocks.conflicts = [];
  mocks.settleAccess.mockReset();
  mocks.removeFromNetwork.mockReset().mockResolvedValue(undefined);
  mocks.runCommand.mockReset();
  mocks.warning.mockReset();
  mocks.success.mockReset();
  mocks.error.mockReset();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  useAppStore.setState({
    environments: { a: env("a", "Alpha"), b: env("b", "Bravo") },
    primaryHostId: "a",
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState({ environments: {}, primaryHostId: null });
});

describe("AccessConflictNotice", () => {
  it("names both computers and settles the pair the way the user chose", async () => {
    const onRemoved = vi.fn();
    render(<AccessConflictNotice conflict={{ firstId: "a", secondId: "b" }} onRemoved={onRemoved} />);

    expect(screen.getByText("Alpha and Bravo disagree about who is in control")).toBeTruthy();
    expect(
      screen.getByText(
        "One of them may be compromised. Choose the computer you trust. The other one loses its say here until you remove it or give it access again.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Trust Alpha" }));
    expect(mocks.settleAccess).toHaveBeenCalledWith("a", "b");
    expect(await screen.findByText("Remove Bravo from the network?")).toBeTruthy();
    expect(
      screen.getByText("Every computer revokes its access. It needs a new code to come back."),
    ).toBeTruthy();
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from network" }),
    );
    await waitFor(() => expect(mocks.removeFromNetwork).toHaveBeenCalledWith("b"));
    expect(onRemoved).toHaveBeenCalled();
  });

  it("settles the other way round and keeps the other computer when removal is cancelled", async () => {
    render(<AccessConflictNotice conflict={{ firstId: "a", secondId: "b" }} />);

    fireEvent.click(screen.getByRole("button", { name: "Trust Bravo" }));
    expect(mocks.settleAccess).toHaveBeenCalledWith("b", "a");
    expect(await screen.findByText("Remove Alpha from the network?")).toBeTruthy();
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Keep it",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.removeFromNetwork).not.toHaveBeenCalled();
  });

  it("shows one toast per new conflicting pair with a Review action", () => {
    mocks.conflicts = [{ firstId: "a", secondId: "b" }];
    const { rerender } = render(<AccessConflictToasts />);
    expect(mocks.warning).toHaveBeenCalledTimes(1);
    const [title, options] = mocks.warning.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe("Two computers disagree about who is in control");
    expect(options.action.label).toBe("Review");
    options.action.onClick();
    expect(mocks.runCommand).toHaveBeenCalledWith("settings.devices");

    rerender(<AccessConflictToasts />);
    expect(mocks.warning).toHaveBeenCalledTimes(1);

    mocks.conflicts = [{ firstId: "b", secondId: "a" }];
    rerender(<AccessConflictToasts />);
    expect(mocks.warning).toHaveBeenCalledTimes(1);

    mocks.conflicts = [{ firstId: "a", secondId: "c" }];
    rerender(<AccessConflictToasts />);
    expect(mocks.warning).toHaveBeenCalledTimes(2);
  });
});
