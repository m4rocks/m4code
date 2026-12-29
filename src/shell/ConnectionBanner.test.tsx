import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { reconnectHost } from "@/runtime/boot";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { ConnectionBanner } from "./ConnectionBanner";

vi.mock("@/runtime/boot", () => ({ reconnectHost: vi.fn() }));

function env(patch: Partial<EnvironmentState> & Pick<EnvironmentState, "id">): EnvironmentState {
  return {
    name: patch.id,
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
    lastError: null,
    ...patch,
  };
}

function setHosts(status: "open" | "offline" | "reconnecting", ...envs: EnvironmentState[]) {
  useAppStore.setState({
    status,
    environments: Object.fromEntries(envs.map((entry) => [entry.id, entry])),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(reconnectHost).mockReset();
  useAppStore.setState({ status: "open", environments: {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ConnectionBanner", () => {
  it("shows a degraded host even while another host is still open", () => {
    setHosts("open", env({ id: "local", name: "This computer", isLocal: true }), env({ id: "mac", name: "MacBook", status: "offline" }));
    render(<ConnectionBanner />);
    expect(screen.getByText("MacBook")).toBeTruthy();
    expect(screen.getByText(/Offline/)).toBeTruthy();
    expect(screen.queryByText("This computer")).toBeNull();
  });

  it("hides a brief reconnecting blip during its grace period and shows once it persists", () => {
    setHosts("reconnecting", env({ id: "mac", name: "MacBook", status: "reconnecting" }));
    render(<ConnectionBanner />);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3900);
    });
    expect(screen.queryByText("MacBook")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByText("MacBook")).toBeTruthy();
    expect(screen.getByText(/Reconnecting…/)).toBeTruthy();
  });

  it("shows a reconnecting host at once when it carries an error", () => {
    setHosts("reconnecting", env({ id: "mac", name: "MacBook", status: "reconnecting", lastError: "Pairing was revoked on that machine." }));
    render(<ConnectionBanner />);
    expect(screen.getByText("MacBook")).toBeTruthy();
    expect(screen.getByText(/Pairing was revoked on that machine\./)).toBeTruthy();
  });

  it("lists each degraded host with its own row and reconnects only the one tapped", () => {
    setHosts(
      "open",
      env({ id: "local", name: "This computer", isLocal: true }),
      env({ id: "mac", name: "MacBook", status: "offline" }),
      env({ id: "pc", name: "Desktop", status: "offline", lastError: "Cannot reach this computer." }),
    );
    render(<ConnectionBanner />);
    const rows = screen.getAllByRole("status");
    expect(rows).toHaveLength(2);

    const desktop = rows.find((row) => row.textContent?.includes("Desktop"))!;
    fireEvent.click(within(desktop).getByRole("button", { name: "Reconnect" }));
    expect(reconnectHost).toHaveBeenCalledTimes(1);
    expect(reconnectHost).toHaveBeenCalledWith("pc");
  });

  it("shows nothing while every host is open", () => {
    setHosts("open", env({ id: "local", name: "This computer", isLocal: true }), env({ id: "mac", name: "MacBook" }));
    render(<ConnectionBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("falls back to the global strip when no host is mounted, with the same grace period", () => {
    useAppStore.setState({ status: "offline", environments: {} });
    const { unmount } = render(<ConnectionBanner />);
    expect(screen.getByText(/Offline\. Still trying to reach the host/)).toBeTruthy();
    unmount();

    useAppStore.setState({ status: "reconnecting", environments: {} });
    render(<ConnectionBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.getByText(/Reconnecting to the host/)).toBeTruthy();
  });
});
