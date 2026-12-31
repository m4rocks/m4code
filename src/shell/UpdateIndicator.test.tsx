import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessUpdateState, UpdateState } from "@/protocol/UpdateState";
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
    harnesses: [],
    ...overrides,
  };
}

function harnessUpdate(overrides: Partial<HarnessUpdateState> = {}): HarnessUpdateState {
  return {
    harness: "claude",
    name: "Claude Code",
    current: "2.1.4",
    latest: null,
    canUpdate: true,
    selfUpdates: false,
    status: "idle",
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
    welcome: {
      host: {
        environmentId: overrides.id,
        hostName: overrides.name,
        address: null,
        protocolVersion: 2,
        version: "1.0.0",
        capabilities: ["harness-updates-v1"],
        pairingOpen: false,
        machine: null,
      },
      home: "/tmp",
      projects: [],
      threads: [],
      harnesses: [],
      usage: [],
      settings: null,
      peers: [],
      seq: 0,
    },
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
    const icon = screen.getByRole("button", { name: "updating" }).querySelector("svg");
    expect(icon?.getAttribute("class")).toContain("animate-[spin-smooth_0.8s_linear_infinite]");
    expect(icon?.getAttribute("class")).not.toContain("animate-spin");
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

  it("lists only active devices in the compact popover and hides idle devices", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "waitingForIdle", waitingSessions: 3 }) }),
      idle: env({ id: "idle", name: "Idle Box", update: update({ status: "idle", checkedAt: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready, 1 waiting for idle" }));
    expect(await screen.findByText("This Mac")).toBeDefined();
    expect(screen.getByText("Remote")).toBeDefined();
    expect(screen.getByText("v1.1.0 ready")).toBeDefined();
    expect(screen.getByText("Waiting for 3 sessions…")).toBeDefined();
    expect(screen.queryByText("Idle Box")).toBeNull();
  });

  it("omits Check all from the compact popover even when multiple devices are checkable", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      alpha: env({ id: "alpha", name: "Alpha", update: update({ status: "idle", checkedAt: 1 }) }),
      beta: env({ id: "beta", name: "Beta", update: update({ status: "idle", checkedAt: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    await screen.findByText("This Mac");
    expect(screen.queryByRole("button", { name: "Check all" })).toBeNull();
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
    const updateButton = within(row as HTMLElement).getByRole("button", { name: "Update m4code on This Mac" });
    fireEvent.click(updateButton);
    await waitFor(() => expect(installSpy).toHaveBeenCalledWith("local", {}));
  });

  it("cancels a waiting device update from the popover with a text Cancel button", async () => {
    const cancelSpy = vi.spyOn(api, "cancelUpdate").mockResolvedValue(update({ status: "idle" }));
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "waitingForIdle", waitingSessions: 1 }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 waiting for idle" }));
    const cancelButton = await screen.findByRole("button", { name: "Cancel m4code update on This Mac" });
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith("local", {}));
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
    await waitFor(() => expect(installAllSpy).toHaveBeenCalledWith("local", "all"));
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

  it("keeps the popover compact when only 1 update is ready", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      remote: env({ id: "remote", name: "Remote", update: update({ status: "installing" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready, updating" }));
    await screen.findByText("This Mac");
    expect(screen.getByText("1 ready · 1 updating")).toBeDefined();
    expect(screen.queryByRole("button", { name: /Update all/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check all" })).toBeNull();
  });

  // ---- harness sub-rows -------------------------------------------------------------------------------------------

  it("shows harness sub-rows under a headless Linux host without an 'App updates unavailable' line", async () => {
    setFleet({
      linux: env({
        id: "linux",
        name: "Linux Box",
        update: update({
          canUpdate: false,
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    // The harness ready state drives the indicator even though the app cannot update.
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    expect(await screen.findByText("Linux Box")).toBeDefined();
    expect(screen.getByText("Claude Code")).toBeDefined();
    expect(screen.getByText("2.1.4 → 2.2.0")).toBeDefined();
    expect(screen.queryByText("App updates unavailable")).toBeNull();
  });

  it("installs a harness update from its sub-row", async () => {
    const installSpy = vi.spyOn(api, "installUpdate").mockResolvedValue(
      update({ canUpdate: false, harnesses: [harnessUpdate({ status: "installing", latest: "2.2.0" })] }),
    );
    setFleet({
      linux: env({
        id: "linux",
        name: "Linux Box",
        update: update({
          canUpdate: false,
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    const updateButton = await screen.findByRole("button", { name: "Update Claude Code on Linux Box" });
    fireEvent.click(updateButton);
    await waitFor(() => expect(installSpy).toHaveBeenCalledWith("linux", { harness: "claude" }));
  });

  it("cancels a waiting harness update from its sub-row", async () => {
    const cancelSpy = vi.spyOn(api, "cancelUpdate").mockResolvedValue(
      update({ canUpdate: false, harnesses: [harnessUpdate({ status: "idle" })] }),
    );
    setFleet({
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update({
          harnesses: [harnessUpdate({ status: "waitingForIdle", waitingSessions: 1, latest: "2.2.0" })],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 waiting for idle" }));
    expect(await screen.findByText("Waiting for 1 session…")).toBeDefined();
    const cancelButton = screen.getByRole("button", { name: "Cancel Claude Code update on This Mac" });
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith("local", { harness: "claude" }));
  });

  it("combines app and harness ready counts in the Update all button", async () => {
    const installAllSpy = vi.spyOn(api, "installAllUpdates").mockResolvedValue({});
    vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));
    setFleet({
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update({ status: "ready", availableVersion: "1.1.0" }),
      }),
      linux: env({
        id: "linux",
        name: "Linux Box",
        update: update({
          canUpdate: false,
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    // 1 ready app + 1 ready harness = 2 updates.
    fireEvent.click(screen.getByRole("button", { name: "2 updates ready" }));
    const updateAllButton = await screen.findByRole("button", { name: "Update all (2)" });
    fireEvent.click(updateAllButton);
    await waitFor(() => expect(installAllSpy).toHaveBeenCalledWith("local", "all"));
  });

  it("keeps up-to-date and self-updating harnesses out of the popover", async () => {
    setFleet({
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update({
          status: "ready",
          availableVersion: "1.1.0",
          harnesses: [
            harnessUpdate({ status: "idle", checkedAt: 1, current: "2.2.0", latest: "2.2.0" }),
            harnessUpdate({ harness: "antigravity", name: "Antigravity", status: "idle", selfUpdates: true, current: "1.5.0" }),
          ],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    await screen.findByText("This Mac");
    expect(screen.queryByText("Claude Code")).toBeNull();
    expect(screen.queryByText("Antigravity")).toBeNull();
  });

  it("shows a single Manage updates link in the footer", async () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    expect(await screen.findByRole("button", { name: "Manage updates" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Manage devices" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage agents" })).toBeNull();
  });

  it("shows 'Update failed' when only errors exist", () => {
    setFleet({
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update({ status: "error", error: "disk full" }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    expect(screen.getByText("Update failed")).toBeDefined();
    expect(screen.getByRole("button", { name: "1 failed" })).toBeDefined();
  });

  it("stays hidden when devices are only checking for updates", () => {
    setFleet({
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ status: "checking" }) }),
    });
    const { container } = render(<UpdateIndicator narrow={false} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows checking harness sub-rows with a spinner", async () => {
    setFleet({
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update({
          status: "ready",
          availableVersion: "1.1.0",
          harnesses: [harnessUpdate({ status: "checking" })],
        }),
      }),
    });
    render(<UpdateIndicator narrow={false} />);
    fireEvent.click(screen.getByRole("button", { name: "1 update ready" }));
    expect(await screen.findByText("Claude Code")).toBeDefined();
    expect(screen.getByText("Checking…")).toBeDefined();
  });
});
