import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";
import { api } from "@/runtime/api";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { UpdateIndicator } from "./UpdateIndicator";

function update(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    canUpdate: true,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
    ...overrides,
  };
}

function env(overrides: Partial<EnvironmentState> & Pick<EnvironmentState, "id" | "name">): EnvironmentState {
  return {
    url: "ws://127.0.0.1:8734",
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
    update: null,
    ...overrides,
  };
}

function setFleet(environments: Record<string, EnvironmentState>, primaryHostId: string | null = "local") {
  useAppStore.setState({ environments, primaryHostId });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ environments: {}, primaryHostId: null });
});

describe("UpdateIndicator", () => {
  it("renders nothing when no device has update activity", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "idle", checkedAt: 1 }) }),
    });
    const { container } = render(<UpdateIndicator narrow={false} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows '1 update' when a single device has a ready update", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    expect(screen.getByRole("button", { name: "1 update ready" })).toBeDefined();
    expect(screen.getByText("1 update")).toBeDefined();
  });

  it("shows a count when multiple devices have ready updates", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    expect(screen.getByText("2 updates")).toBeDefined();
    expect(screen.getByRole("button", { name: "2 updates ready" })).toBeDefined();
  });

  it("ready updates take priority over waiting and installing", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "waitingForIdle", waitingSessions: 2 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    // Ready wins: label shows the ready count, not "Waiting for idle".
    expect(screen.getByText("1 update")).toBeDefined();
    expect(screen.getByRole("button", { name: "1 update ready, 1 waiting for idle" })).toBeDefined();
  });

  it("shows 'Waiting for idle' when a device is waiting and nothing is ready", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "waitingForIdle", waitingSessions: 2 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    expect(screen.getByText("Waiting for idle")).toBeDefined();
    expect(screen.getByRole("button", { name: "1 waiting for idle" })).toBeDefined();
  });

  it("shows 'Updating…' when a device is installing and nothing is ready", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "installing" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    expect(screen.getByText("Updating…")).toBeDefined();
  });

  it("shows a compact badge with readyCount in narrow mode", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={true} />);
    const button = screen.getByRole("button", { name: "1 update ready" });
    expect(button).toBeDefined();
    expect(button.textContent).toContain("1");
  });

  it("shows a status dot instead of a count badge in narrow mode when only waiting", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "waitingForIdle", waitingSessions: 1 }) }),
    });
    render(<UpdateIndicator narrow={true} />);
    const button = screen.getByRole("button", { name: "1 waiting for idle" });
    expect(button).toBeDefined();
    // No numeric badge — just the icon and a status dot.
    expect(button.textContent).not.toContain("1");
  });

  it("lists devices with their status in the popover, actionable rows first", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "waitingForIdle", waitingSessions: 3 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready, 1 waiting for idle" }));
    expect(await screen.findByText("This Mac")).toBeDefined();
    expect(screen.getByText("Remote")).toBeDefined();
    expect(screen.getByText("v1.1.0 ready")).toBeDefined();
    expect(screen.getByText("Waiting for 3 sessions…")).toBeDefined();
  });

  it("shows summary counts in the header when fleet buttons are below threshold", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "waitingForIdle", waitingSessions: 3 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready, 1 waiting for idle" }));
    // Only 1 ready and 0 checkable — below the >= 2 threshold, so summary counts show instead of buttons.
    expect(await screen.findByText("1 ready · 1 waiting")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Update all (1)" })).toBeNull();
  });

  it("installs a single device update from the popover", async () => {
    const installSpy = vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    const deviceRow = await screen.findByText("This Mac");
    const row = deviceRow.closest("div.flex.items-center.gap-2");
    const updateButton = within(row as HTMLElement).getByRole("button", { name: "Update" });
    fireEvent.click(updateButton);
    await waitFor(() => expect(installSpy).toHaveBeenCalledWith("local", undefined));
  });

  it("cancels a waiting device update from the popover with a text Cancel button", async () => {
    const cancelSpy = vi.spyOn(api, "cancelUpdate").mockResolvedValue(update({ status: "idle" }));
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "waitingForIdle", waitingSessions: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 waiting for idle" }));
    const cancelButton = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith("local", undefined));
  });

  it("shows Update all only when readyCount >= 2", async () => {
    const installAllSpy = vi.spyOn(api, "installAllUpdates").mockResolvedValue({});
    vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "2 updates ready" }));
    const updateAllButton = await screen.findByRole("button", { name: "Update all (2)" });
    fireEvent.click(updateAllButton);
    await waitFor(() => expect(installAllSpy).toHaveBeenCalledWith("local"));
  });

  it("hides Update all when only 1 device is ready", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    await screen.findByText("This Mac");
    expect(screen.queryByRole("button", { name: /Update all/ })).toBeNull();
  });

  it("shows Check all only when checkableCount >= 2", async () => {
    const checkAllSpy = vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});
    vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    // Two idle devices (both have "check" as primary action) + one ready device for indicator visibility.
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      alpha: env({ id: "alpha", name: "Alpha", update: update({ status: "idle", checkedAt: 1 }) }),
      beta: env({ id: "beta", name: "Beta", update: update({ status: "idle", checkedAt: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    const checkAllButton = await screen.findByRole("button", { name: "Check all" });
    fireEvent.click(checkAllButton);
    await waitFor(() => expect(checkAllSpy).toHaveBeenCalled());
  });

  it("hides Check all when fewer than 2 devices have check as primary action", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "idle", checkedAt: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    await screen.findByText("This Mac");
    // Only 1 idle device → checkableCount is 1, below the >= 2 threshold.
    expect(screen.queryByRole("button", { name: "Check all" })).toBeNull();
  });
});
