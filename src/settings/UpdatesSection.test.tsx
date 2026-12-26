import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessUpdateState, UpdateState } from "@/protocol/UpdateState";
import { api } from "@/runtime/api";
import { orderEnvironments, useAppStore, type EnvironmentState } from "@/runtime/store";

import { UpdatesSection } from "./UpdatesSection";

function update(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    canUpdate: true,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: 1,
    harnesses: [],
    ...overrides,
  };
}

function harnessUpdate(overrides: Partial<HarnessUpdateState> = {}): HarnessUpdateState {
  return {
    harness: "claude",
    name: "Claude Code",
    current: "2.1.4",
    latest: "2.1.4",
    canUpdate: true,
    selfUpdates: false,
    status: "idle",
    waitingSessions: 0,
    error: null,
    checkedAt: 1,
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
    settings: {},
    peers: [],
    update: null,
    ...overrides,
  };
}

function renderUpdates(environments: Record<string, EnvironmentState>, primaryHostId: string | null = "mac") {
  useAppStore.setState({ environments, primaryHostId });
  const ordered = orderEnvironments(environments);
  return render(
    <UpdatesSection
      envs={ordered}
      hostId={primaryHostId ?? ordered[0]?.id ?? null}
      onPickHost={vi.fn()}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ environments: {}, primaryHostId: null });
});

describe("UpdatesSection", () => {
  it("lists every device with its m4code row and all coding agents (including up-to-date and self-updating)", () => {
    renderUpdates({
      mac: env({
        id: "mac",
        name: "Studio Mac",
        isLocal: true,
        update: update({
          status: "ready",
          availableVersion: "1.1.0",
          harnesses: [
            harnessUpdate({ harness: "claude", name: "Claude Code", current: "2.1.4", latest: "2.2.0", status: "ready" }),
            harnessUpdate({ harness: "codex", name: "Codex", current: "0.42.0", latest: "0.42.0", status: "idle" }),
            harnessUpdate({ harness: "antigravity", name: "Antigravity", current: "1.5.0", latest: "1.5.0", status: "idle", selfUpdates: true }),
          ],
        }),
      }),
      linux: env({
        id: "linux",
        name: "Linux Box",
        update: update({
          canUpdate: false,
          harnesses: [
            harnessUpdate({ harness: "claude", name: "Claude Code", current: "2.1.0", latest: "2.2.0", status: "waitingForIdle", waitingSessions: 2 }),
          ],
        }),
      }),
    });

    expect(screen.getByText("2 ready · 1 waiting")).toBeDefined();
    expect(screen.getByRole("heading", { name: /Studio Mac/ })).toBeDefined();
    expect(screen.getByRole("heading", { name: /Linux Box/ })).toBeDefined();
    expect(screen.getByText("App updates unavailable")).toBeDefined();
    expect(screen.getByText("2.2.0 available")).toBeDefined();
    expect(screen.getByText("Up to date")).toBeDefined();
    expect(screen.getByText("Updates in background")).toBeDefined();
    expect(screen.getByText("Waiting for 2 sessions…")).toBeDefined();
    expect(screen.getByRole("button", { name: "Check all" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Update all (2)" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Update Claude Code on Studio Mac" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Cancel Claude Code update on Linux Box" })).toBeDefined();
  });

  it("uses 'Check for updates' for a single device, omits duplicate device Check, and hides Update all below threshold", () => {
    renderUpdates({
      mac: env({
        id: "mac",
        name: "Studio Mac",
        isLocal: true,
        update: update({ status: "ready", availableVersion: "1.1.0" }),
      }),
    });
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Check Studio Mac for updates" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update all/ })).toBeNull();
  });

  it("dispatches fleet Check all, per-device Check, and Update all", async () => {
    const checkAllSpy = vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});
    const checkSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update());
    const installAllSpy = vi.spyOn(api, "installAllUpdates").mockResolvedValue({});
    vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));

    renderUpdates({
      mac: env({
        id: "mac",
        name: "Studio Mac",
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

    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await waitFor(() => expect(checkAllSpy).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Check Studio Mac for updates" }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledWith("mac", { target: "all" }));

    fireEvent.click(screen.getByRole("button", { name: "Update all (2)" }));
    await waitFor(() => expect(installAllSpy).toHaveBeenCalledWith("mac", "all"));
  });

  it("installs a single harness update and toggles Automatic checks", async () => {
    const installSpy = vi.spyOn(api, "installUpdate").mockResolvedValue(
      update({ canUpdate: false, harnesses: [harnessUpdate({ status: "installing", latest: "2.2.0" })] }),
    );
    const setSettingsSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);

    renderUpdates({
      linux: env({
        id: "linux",
        name: "Linux Box",
        isLocal: true,
        update: update({
          canUpdate: false,
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
      }),
    }, "linux");

    fireEvent.click(screen.getByRole("button", { name: "Update Claude Code on Linux Box" }));
    await waitFor(() => expect(installSpy).toHaveBeenCalledWith("linux", { harness: "claude" }));

    fireEvent.click(screen.getByRole("switch", { name: "Automatic checks" }));
    await waitFor(() => expect(setSettingsSpy).toHaveBeenCalledWith("auto_update", false, "linux"));
  });

  it("names the host in Automatic checks description when linked peers exist under one direct connection", () => {
    renderUpdates({
      mac: env({
        id: "mac",
        name: "Studio Mac",
        isLocal: true,
        update: update({ status: "idle", checkedAt: 1 }),
        peers: [
          {
            hostId: "peer-linux",
            hostName: "Linux Box",
            address: "linux.ts.net:8734",
            linked: true,
            reachable: true,
            lastReachedAt: 1,
            lastError: null,
            viaHostId: null,
            machine: null,
            clients: [],
            threads: [],
            update: update({ canUpdate: false, checkedAt: 1 }),
          },
        ],
      }),
    });
    expect(screen.getByText(/The desktop app on Studio Mac checks m4code/)).toBeDefined();
  });
});
