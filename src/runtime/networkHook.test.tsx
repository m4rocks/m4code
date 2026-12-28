import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useHosts } from "./hosts";
import { accessConflicts, useAccessConflicts } from "./network";
import { useAppStore, type EnvironmentState } from "./store";

function env(id: string, overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id,
    name: id,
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
    claims: {},
    openSince: 5_000_000,
    ...overrides,
  };
}

function ConflictProbe() {
  const conflicts = useAccessConflicts();
  return <div data-testid="conflicts">{conflicts.length}</div>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(5_000_000);
  useHosts.setState({
    hosts: [],
    dismissedPeerIds: [],
    pendingJoins: [],
    vouched: {},
    controlled: [],
  });
  useAppStore.setState({ environments: {}, primaryHostId: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useAccessConflicts", () => {
  it("re-renders when the 45 s standoff is over", async () => {
    const x = env("x", { claims: { a: { access: "controlled", since: 5_000_000 } } });
    const a = env("a", { claims: {} });
    useAppStore.setState({ environments: { x, a } });
    render(<ConflictProbe />);
    expect(screen.getByTestId("conflicts").textContent).toBe("0");
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(Date.now()).toBe(5_045_000);
    expect(accessConflicts(useAppStore.getState().environments)).toHaveLength(1);
    expect(screen.getByTestId("conflicts").textContent).toBe("1");
  });

  it("does not schedule a timer when there is no standoff candidate", () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const set = vi.spyOn(globalThis, "setTimeout");
    useAppStore.setState({ environments: { a: env("a"), b: env("b") } });
    render(<ConflictProbe />);
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
    clear.mockRestore();
  });
});
