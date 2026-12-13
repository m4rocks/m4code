import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PlatformProvider } from "@/platform/usePlatform";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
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
  useAppStore.setState({ settings: null, harnesses: [] });
  delete document.documentElement.dataset.theme;
});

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
    await waitFor(() => expect(screen.getByRole("heading", { name: "General" })).toBeDefined());
    for (const page of ["Sessions", "Harnesses", "Projects", "Notifications", "Devices", "About", "General"]) {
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
      settings: { auto_compact: false, follow_up: "steer", client: { theme: "light" } },
    });
    renderDialog();
    runCommand("settings.open");
    const theme = await screen.findByRole("combobox", { name: "Theme" });
    expect(theme.textContent).toBe("Light");
    fireEvent.click(screen.getAllByRole("button", { name: "Sessions" })[0] as HTMLElement);
    expect(screen.getByRole("switch", { name: "Auto-compact" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByLabelText("Auto-compact threshold")).toBeNull();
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
          models: [{ id: "opus", name: "Claude Opus" }],
          efforts: ["low", "medium", "high", "max"],
        }),
        harness({
          harness: "codex",
          name: "Codex",
          models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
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
    expect(screen.getByRole("combobox", { name: "Default effort" }).textContent).toBe("Harness default");

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "Harness default" }));
    expect(singleSpy).toHaveBeenCalledWith("new_session.model", null, undefined);
    expect(trigger.textContent).toContain("Harness default");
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
});
