import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { UpdateState } from "@/protocol/UpdateState";
import type { Welcome } from "@/protocol/Welcome";
import { api } from "@/runtime/api";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";

import { SettingsDialog } from "./SettingsDialog";

function renderDialog(platform: Platform | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PlatformProvider platform={platform}>
        <SettingsDialog />
      </PlatformProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ welcome: null, settings: null, harnesses: [], environments: {}, primaryHostId: null });
  delete document.documentElement.dataset.theme;
});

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

function welcomeFor(id: string, name: string, version = "1.0.0-beta.7", update?: Welcome["update"]): Welcome {
  return {
    host: {
      environmentId: id,
      hostName: name,
      address: `https://${name.toLowerCase()}.example.ts.net:8734`,
      protocolVersion: 2,
      version,
      capabilities: [],
      pairingOpen: false,
      machine: "laptop",
    },
    home: `/Users/${name.toLowerCase()}`,
    projects: [],
    threads: [],
    harnesses: [],
    usage: [],
    settings: {},
    peers: [],
    update,
    seq: 1,
  };
}

function harness(overrides: Partial<HarnessInfo> & Pick<HarnessInfo, "harness" | "name">): HarnessInfo {
  return {
    enabled: true,
    problem: null,
    models: [],
    efforts: ["low", "medium", "high"],
    permissions: ["read-only", "auto", "full-access"],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
    ...overrides,
  };
}

describe("SettingsDialog", () => {
  it("opens from its command and walks every page", async () => {
    renderDialog();
    runCommand("settings.open");
    expect(await screen.findByRole("heading", { name: "General" }, { timeout: 5000 })).toBeDefined();
    for (const page of ["Sessions", "Agents", "Projects", "Notifications", "Devices", "About", "General"]) {
      fireEvent.click(screen.getAllByRole("button", { name: page })[0] as HTMLElement);
      expect(screen.getByRole("heading", { name: page })).toBeDefined();
    }
  });

  it("applies the theme it is asked for", async () => {
    renderDialog();
    runCommand("settings.open");
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Theme" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("draws the host's settings once they arrive", async () => {
    useAppStore.setState({
      settings: { auto_compact: false, idle_compact: false, follow_up: "steer", client: { theme: "light" } },
    });
    renderDialog();
    runCommand("settings.open");
    const theme = await screen.findByRole("combobox", { name: "Theme" });
    expect(theme.textContent).toBe("Light");
    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);
    expect(screen.getByRole("switch", { name: "Auto-compact" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByLabelText(/Auto-compact threshold/)).toBeNull();
    expect(screen.getByRole("switch", { name: "Compact when idle" }).getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("switches harness and model atomically via the shared model picker and resets unsupported effort", async () => {
    const batchSpy = vi.spyOn(api, "setSettingsBatch").mockResolvedValue(null);
    const singleSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);
    useAppStore.setState({
      settings: { harness: "claude", new_session: { model: "opus", effort: "max", permission_mode: "auto" } },
      harnesses: [
        harness({
          harness: "claude",
          name: "Claude Code",
          models: [{ id: "opus", name: "Claude Opus", efforts: ["low", "medium", "high", "max"] }],
          efforts: ["low", "medium", "high", "max"],
        }),
        harness({
          harness: "codex",
          name: "Codex",
          models: [{ id: "gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"] }],
          efforts: ["low", "medium", "high"],
        }),
      ],
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);

    const trigger = screen.getByRole("button", { name: "Default model" });
    expect(trigger.textContent).toContain("Claude Opus");

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("GPT-5.4"));

    expect(batchSpy).toHaveBeenCalledWith(
      [
        { path: "harness", value: "codex" },
        { path: "new_session.model", value: "gpt-5.4" },
        { path: "new_session.effort", value: null },
      ],
      undefined,
    );
    expect(trigger.textContent).toContain("GPT-5.4");
    fireEvent.keyDown(screen.getByPlaceholderText("Search models"), { key: "Escape" });
    expect(screen.getByRole("combobox", { name: "Default thinking level" }).textContent).toBe("Agent default");

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "Agent default" }));
    expect(singleSpy).toHaveBeenCalledWith("new_session.model", null, undefined);
    expect(trigger.textContent).toContain("Agent default");
  });

  it("supports browser history back and forward navigation across settings pages", async () => {
    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });

    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "Sessions" });

    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "About" });

    // Simulate stepping back in browser history to Sessions.
    window.history.replaceState({ m4codeSettings: { page: "sessions", browsing: false, depth: 2 } }, "");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await screen.findByRole("heading", { name: "Sessions" });

    // Stepping back past settings closes the dialog.
    window.history.replaceState({}, "");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Sessions" })).toBeNull());
  });

  it("names the device on per-device sections and pages, including About", async () => {
    const setSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);
    useAppStore.setState({
      primaryHostId: "env-laptop",
      settings: { usage_display: "used", wake_lock: true },
      environments: {
        "env-laptop": env({ id: "env-laptop", name: "Laptop", isLocal: true, settings: { usage_display: "used", wake_lock: true } }),
        "env-desktop": env({ id: "env-desktop", name: "Desktop", isLocal: false, settings: { usage_display: "used", wake_lock: false } }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });

    // General header has no device selector; Appearance and Commits show Synced, System & Terminal pick the device.
    expect(screen.queryByRole("combobox", { name: "Settings device scope" })).toBeNull();
    expect(screen.getAllByText("Synced to 2 devices")).toHaveLength(2);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.getAllByRole("combobox", { name: /^Device for/ })).toHaveLength(2);
    expect(screen.getByRole("switch", { name: "Prevent sleep" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Device for system settings" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Desktop" }));
    expect(screen.getByRole("switch", { name: "Prevent sleep" }).getAttribute("aria-checked")).toBe("false");

    fireEvent.click(screen.getByRole("switch", { name: "Prevent sleep" }));
    expect(setSpy).toHaveBeenCalledWith("wake_lock", true, "env-desktop");

    // Projects and About keep the device picked in General.
    fireEvent.click(screen.getAllByRole("button", { name: "Projects" })[0] as HTMLElement);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Settings device scope" }).textContent).toContain("Desktop");

    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Settings device scope" }).textContent).toContain("Desktop");

    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);
    expect(screen.getByText("Synced to 2 devices")).toBeDefined();

    fireEvent.click(screen.getAllByRole("button", { name: "Devices" })[0] as HTMLElement);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.queryByText("Synced to 2 devices")).toBeNull();
  });

  it("shows the selected desktop in About and keeps native updates on the local desktop", async () => {
    const buzzardUpdate: UpdateState = {
      canUpdate: true,
      version: "1.0.0-beta.7",
      status: "ready",
      availableVersion: "1.1.0",
      waitingSessions: 0,
      error: null,
      checkedAt: Date.now(),
    };
    const buzzard = welcomeFor("env-buzzard", "Buzzard", "1.0.0-beta.7", buzzardUpdate);
    const osprey = welcomeFor("env-osprey", "Osprey", "1.0.0-beta.6");
    const platform: Platform = {
      kind: "desktop",
      platformName: "macos",
      connection: vi.fn(async () => ({ url: "", token: null })),
      openExternal: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
      pickFolder: null,
      window: null,
    };
    useAppStore.setState({
      welcome: buzzard,
      settings: {},
      primaryHostId: "env-buzzard",
      environments: {
        "env-buzzard": env({ id: "env-buzzard", name: "Buzzard", isLocal: true, welcome: buzzard, settings: { auto_resume_on_startup: true }, update: buzzardUpdate }),
        "env-osprey": env({ id: "env-osprey", name: "Osprey", isLocal: false, welcome: osprey, settings: {}, update: { canUpdate: false, version: "1.0.0-beta.6", status: "idle", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null } }),
      },
    });

    renderDialog(platform);
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Device for system settings" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Osprey" }));
    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "About" });

    expect(screen.getByRole("combobox", { name: "Settings device scope" }).textContent).toContain("Osprey");
    expect(screen.getAllByText("Osprey").length).toBeGreaterThan(0);
    expect(screen.getAllByText("m4code 1.0.0-beta.6").length).toBeGreaterThan(0);
    expect(screen.getByText("Open the installed desktop app on Osprey to update m4code.")).toBeDefined();
    expect(screen.queryByRole("switch", { name: "Automatic checks" })).toBeNull();
    expect(screen.getByText("Running as")).toBeDefined();
    expect(screen.getByText("macOS desktop")).toBeDefined();

    act(() => {
      useAppStore.getState().setEnvironmentStatus("env-osprey", "offline");
    });
    expect((await screen.findAllByText("Osprey is offline.")).length).toBeGreaterThan(0);
    expect(screen.getByText(/Showing information from the last connection/)).toBeDefined();

    // Buzzard has a ready update with auto-resume on: the CTA is "Restart and update".
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Settings device scope" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Buzzard" }));
    expect(await screen.findByText("v1.1.0 is ready. Active sessions will resume after restart.")).toBeDefined();
    expect(screen.getByRole("switch", { name: "Automatic checks" })).toBeDefined();
    expect(await screen.findByRole("button", { name: "Restart and update" })).not.toHaveProperty("disabled", true);
    expect(screen.getAllByText("m4code 1.0.0-beta.7").length).toBeGreaterThan(0);

    act(() => {
      useAppStore.getState().setEnvironmentStatus("env-buzzard", "offline");
    });
    expect((await screen.findAllByText("Buzzard is offline.")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Restart and update" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("switch", { name: "Automatic checks" })).toHaveProperty("disabled", true);
  });

  it("keeps shared-notification switches usable while any desktop is connected", async () => {
    useAppStore.setState({
      welcome: null,
      settings: {},
      primaryHostId: "env-a",
      environments: {
        "env-a": env({ id: "env-a", name: "Alpha", status: "reconnecting" }),
        "env-b": env({ id: "env-b", name: "Beta", status: "open" }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "Notifications" })[0] as HTMLElement);

    expect(screen.getByRole("switch", { name: "A session finishes" })).not.toHaveProperty("disabled", true);
    act(() => {
      useAppStore.getState().setEnvironmentStatus("env-b", "offline");
    });
    expect(screen.getByRole("switch", { name: "A session finishes" })).toHaveProperty("disabled", true);
  });

  it("keeps this client visible when the selected host has no cached frame", async () => {
    const platform: Platform = {
      kind: "desktop",
      platformName: "windows",
      connection: vi.fn(async () => ({ url: "", token: null })),
      openExternal: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
      pickFolder: null,
      window: null,
    };
    useAppStore.setState({
      welcome: null,
      settings: {},
      primaryHostId: "env-new",
      environments: {
        "env-new": env({ id: "env-new", name: "New", status: "offline", isLocal: true, welcome: null, settings: null }),
      },
    });

    renderDialog(platform);
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    expect(screen.getByText("New is offline.")).toBeDefined();
    expect(screen.getByText(/No settings from this host are available yet/)).toBeDefined();

    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    expect(screen.getByText("New is offline.")).toBeDefined();
    expect(screen.getByText(/No information from this host is available yet/)).toBeDefined();
    expect(screen.getByText("Waiting for the host's first frame")).toBeDefined();
    expect(screen.getByText("Running as")).toBeDefined();
    expect(screen.getByText("Windows desktop")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });

  it("marks an offline host and keeps its last known information readable", async () => {
    const welcome = welcomeFor("env-buzzard", "Buzzard", "1.0.0-beta.6");
    const offlineSettings = {
      usage_display: "left",
      wake_lock: false,
      shell: "/bin/fish",
      disable_agent_attribution: true,
      client: { theme: "dark" },
    };
    useAppStore.setState({
      welcome,
      settings: offlineSettings,
      primaryHostId: "env-buzzard",
      environments: {
        "env-buzzard": env({ id: "env-buzzard", name: "Buzzard", status: "offline", welcome, settings: offlineSettings }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    expect(screen.getByText("Buzzard is offline.")).toBeDefined();
    expect(screen.getByText(/Showing settings from the last connection/)).toBeDefined();
    expect(screen.getByRole("combobox", { name: "Theme" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("switch", { name: "Prevent sleep" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("textbox", { name: "Shell executable" })).toHaveProperty("disabled", true);
    for (const label of ["Theme", "Usage meters", "Credit agents", "Prevent sleep", "Shell executable"]) {
      expect(screen.queryByRole("button", { name: `Revert ${label} to default` })).toBeNull();
    }

    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    expect(screen.getByText("Buzzard is offline.")).toBeDefined();
    expect(screen.getByText(/Showing information from the last connection/)).toBeDefined();
    expect(screen.getAllByText("m4code 1.0.0-beta.6").length).toBeGreaterThan(0);
    expect(screen.getByText("Open the installed desktop app on Buzzard to update m4code.")).toBeDefined();
  });

  it("marks device-specific settings as local only even with a single device", async () => {
    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    expect(screen.getAllByText("Local only").length).toBe(2);
  });

  it("shows a revert-to-default icon button only for non-default settings and resets them", async () => {
    const setSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);
    useAppStore.setState({
      primaryHostId: "env-laptop",
      settings: { client: { theme: "dark" }, usage_display: "used", wake_lock: false },
      environments: {
        "env-laptop": env({
          id: "env-laptop",
          name: "Laptop",
          isLocal: true,
          settings: { client: { theme: "dark" }, usage_display: "used", wake_lock: false },
        }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });

    // Default setting has no revert button; non-default settings do.
    expect(screen.queryByRole("button", { name: "Revert Usage meters to default" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Revert Theme to default" }));
    expect(setSpy).toHaveBeenCalledWith("client.theme", "system", undefined);
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(screen.queryByRole("button", { name: "Revert Theme to default" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Revert Prevent sleep to default" }));
    expect(setSpy).toHaveBeenCalledWith("wake_lock", true, "env-laptop");
    expect(screen.queryByRole("button", { name: "Revert Prevent sleep to default" })).toBeNull();
  });

  it("does not render an Install button when a check error has no available version", async () => {
    const errorUpdate: UpdateState = {
      canUpdate: true,
      version: "1.0.0-beta.7",
      status: "error",
      availableVersion: null,
      waitingSessions: 0,
      error: "network unreachable",
      checkedAt: Date.now(),
    };
    const buzzard = welcomeFor("env-buzzard", "Buzzard", "1.0.0-beta.7", errorUpdate);
    useAppStore.setState({
      welcome: buzzard,
      settings: {},
      primaryHostId: "env-buzzard",
      environments: {
        "env-buzzard": env({ id: "env-buzzard", name: "Buzzard", isLocal: true, welcome: buzzard, settings: {}, update: errorUpdate }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "About" });

    // Error status is shown, but no Install button since availableVersion is null.
    expect(screen.getByText(/network unreachable/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Restart and update" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    // Check button is still available to retry.
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDefined();
  });

  it("recovers from a deferred install through cancel and retry without a stuck disabled state", async () => {
    const waitingUpdate: UpdateState = {
      canUpdate: true,
      version: "1.0.0-beta.7",
      status: "waitingForIdle",
      availableVersion: "1.1.0",
      waitingSessions: 2,
      error: null,
      checkedAt: Date.now(),
    };
    const buzzard = welcomeFor("env-buzzard", "Buzzard", "1.0.0-beta.7", waitingUpdate);
    const cancelSpy = vi.spyOn(api, "cancelUpdate").mockResolvedValue({
      ...waitingUpdate,
      status: "ready",
      waitingSessions: 0,
    });
    useAppStore.setState({
      welcome: buzzard,
      settings: {},
      primaryHostId: "env-buzzard",
      environments: {
        "env-buzzard": env({ id: "env-buzzard", name: "Buzzard", isLocal: true, welcome: buzzard, settings: {}, update: waitingUpdate }),
      },
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "About" });

    // Waiting state shows a "Cancel update" CTA, not an Install button.
    expect(screen.getByText(/Waiting for 2 sessions to finish/)).toBeDefined();
    const cancelButton = screen.getByRole("button", { name: "Cancel update" });
    expect(cancelButton).not.toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Restart and update" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();

    // Cancel the deferred install.
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalled());

    // Simulate the host pushing the post-cancel state: ready to install.
    act(() => {
      const current = useAppStore.getState().environments["env-buzzard"]!;
      useAppStore.setState({
        environments: {
          ...useAppStore.getState().environments,
          "env-buzzard": {
            ...current,
            update: { ...waitingUpdate, status: "ready", waitingSessions: 0 },
          },
        },
      });
    });

    // The Install CTA appears and is enabled — no stuck disabled state from the previous action.
    // autoResume is off by default here, so the CTA reads "Update".
    const installButton = await screen.findByRole("button", { name: "Update" });
    expect(installButton).not.toHaveProperty("disabled", true);
  });
});
