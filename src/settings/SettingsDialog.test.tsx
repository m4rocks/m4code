import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PlatformProvider } from "@/platform/usePlatform";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { api } from "@/runtime/api";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";

import { SettingsDialog } from "./SettingsDialog";

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PlatformProvider platform={null}>
        <SettingsDialog />
      </PlatformProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ settings: null, harnesses: [], environments: {}, primaryHostId: null });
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
    ...overrides,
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

  it("names the device on per-device sections and pages while keeping About local only", async () => {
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

    // General header has no device selector; Appearance shows Synced, System & Terminal pick the device.
    expect(screen.queryByRole("combobox", { name: "Settings device scope" })).toBeNull();
    expect(screen.getByText("Synced to 2 devices")).toBeDefined();
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.getAllByRole("combobox", { name: /^Device for/ })).toHaveLength(2);
    expect(screen.getByRole("switch", { name: "Prevent sleep" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Device for system settings" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Desktop" }));
    expect(screen.getByRole("switch", { name: "Prevent sleep" }).getAttribute("aria-checked")).toBe("false");

    fireEvent.click(screen.getByRole("switch", { name: "Prevent sleep" }));
    expect(setSpy).toHaveBeenCalledWith("wake_lock", true, "env-desktop");

    // Projects keeps the device picked in General; About is strictly Local only.
    fireEvent.click(screen.getAllByRole("button", { name: "Projects" })[0] as HTMLElement);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Settings device scope" }).textContent).toContain("Desktop");

    fireEvent.click(screen.getAllByRole("button", { name: "About" })[0] as HTMLElement);
    expect(screen.getByText("Local only")).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Settings device scope" })).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);
    expect(screen.getByText("Synced to 2 devices")).toBeDefined();

    fireEvent.click(screen.getAllByRole("button", { name: "Devices" })[0] as HTMLElement);
    expect(screen.queryByText("Local only")).toBeNull();
    expect(screen.queryByText("Synced to 2 devices")).toBeNull();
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

  it("configures Context scout under Background models with Automatic, a model, or None", async () => {
    const setSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);
    useAppStore.setState({
      settings: {},
      harnesses: [
        harness({
          harness: "codex",
          name: "Codex",
          models: [{ id: "gpt-5.4-mini", name: "GPT-5.4 Mini", efforts: ["low", "medium"] }],
        }),
      ],
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);

    expect(screen.queryByRole("switch", { name: "Context scout" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "Context scout model" });
    expect(trigger.textContent).toContain("Automatic");

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("GPT-5.4 Mini"));
    expect(setSpy).toHaveBeenCalledWith("scout_model", { harness: "codex", id: "gpt-5.4-mini" }, undefined);
    expect(trigger.textContent).toContain("GPT-5.4 Mini");

    fireEvent.click(await screen.findByRole("option", { name: "None" }));
    expect(setSpy).toHaveBeenCalledWith("scout_model", "none", undefined);
    expect(trigger.textContent).toContain("None");

    fireEvent.keyDown(screen.getByPlaceholderText("Search models"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Revert the context scout model to automatic" }));
    expect(setSpy).toHaveBeenCalledWith("scout_model", null, undefined);
    expect(trigger.textContent).toContain("Automatic");
  });

  it("keeps Completion review off until Automatic or a model is chosen, and can turn it off again", async () => {
    const setSpy = vi.spyOn(api, "setSettings").mockResolvedValue(null);
    useAppStore.setState({
      settings: {},
      harnesses: [harness({ harness: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4", efforts: ["medium"] }] })],
    });

    renderDialog();
    runCommand("settings.open");
    await screen.findByRole("heading", { name: "General" });
    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);

    const trigger = screen.getByRole("button", { name: "Completion review model" });
    const off = () => screen.queryByRole("button", { name: "Turn completion review off" });
    expect(trigger.textContent).toContain("None");
    expect(off()).toBeNull();

    fireEvent.click(trigger);
    const options = await screen.findAllByRole("option");
    expect(options.slice(0, 2).map((option) => option.textContent)).toEqual(["None", "Automatic"]);
    fireEvent.click(options[1] as HTMLElement);
    expect(setSpy).toHaveBeenCalledWith("review_model", null, undefined);
    expect(trigger.textContent).toContain("Automatic");

    fireEvent.click(await screen.findByText("GPT-5.4"));
    expect(setSpy).toHaveBeenCalledWith("review_model", { harness: "codex", id: "gpt-5.4" }, undefined);

    fireEvent.keyDown(screen.getByPlaceholderText("Search models"), { key: "Escape" });
    fireEvent.click(off() as HTMLElement);
    expect(setSpy).toHaveBeenCalledWith("review_model", "none", undefined);
    expect(trigger.textContent).toContain("None");
  });
});
