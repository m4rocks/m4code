import "@/ui/theme.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import type { HarnessConfig } from "@/protocol/HarnessConfig";
import { PlatformProvider } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";

import { SettingsDialog } from "./SettingsDialog";

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["harnessConfigs", null, "codex", undefined], {
    harness: "codex", enabled: true, problem: null, models: [], picked: null, claude: null, features: [],
    delegation: { on: true, crossHarness: true, refusal: null },
    setup: { installed: true, executable: null, authenticated: true, account: null, installCommand: null, canSignOut: false },
  } satisfies HarnessConfig);
  return render(
    <QueryClientProvider client={client}>
      <PlatformProvider platform={null}>
        <SettingsDialog />
      </PlatformProvider>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(async () => {
  cleanup();
  await page.viewport(1280, 860);
  useAppStore.setState({ welcome: null, settings: null, harnesses: [], environments: {}, primaryHostId: null });
  history.replaceState(null, "", "/");
});

describe("Settings on a phone", () => {
  it("walks back and forward through an agent, Agents and the list, even from a shortcut", async () => {
    await page.viewport(390, 844);
    renderDialog();
    await act(async () => {
      runCommand("settings.harnesses");
      runCommand("settings.harnesses");
    });
    const configure = () => screen.findByRole("button", { name: "Configure Codex" }, { timeout: 10_000 });
    fireEvent.click(await configure());
    expect(await screen.findByRole("heading", { name: "Codex" })).toBeDefined();
    history.back();
    await configure();
    history.back();
    await screen.findByRole("navigation", { name: "Settings pages" });
    history.forward();
    await configure();
    history.forward();
    await screen.findByRole("heading", { name: "Codex" });
    fireEvent.click(screen.getByRole("button", { name: "Back to Agents" }));
    await configure();
    fireEvent.click(screen.getByRole("button", { name: "All settings" }));
    await screen.findByRole("navigation", { name: "Settings pages" });
    history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("returns to All settings from a shortcut opened in a different subsection", async () => {
    await page.viewport(390, 844);
    renderDialog();
    await act(async () => { runCommand("settings.harnesses"); });
    fireEvent.click(await screen.findByRole("button", { name: "Configure Codex" }, { timeout: 10_000 }));
    await screen.findByRole("heading", { name: "Codex" });
    await act(async () => { runCommand("settings.updates"); });
    fireEvent.click(await screen.findByRole("button", { name: "All settings" }));
    await screen.findByRole("navigation", { name: "Settings pages" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "All settings" })).toBeNull());
    expect(screen.getByRole("navigation", { name: "Settings pages" })).toBeDefined();
  });

  it("closes every level from agent detail without stepping past the underlying page", async () => {
    await page.viewport(390, 844);
    history.replaceState({ source: "thread" }, "");
    renderDialog();
    await act(async () => { runCommand("settings.open"); });
    fireEvent.click(await screen.findByRole("button", { name: /^Agents/ }, { timeout: 10_000 }));
    fireEvent.click(await screen.findByRole("button", { name: "Configure Codex" }));
    await screen.findByRole("heading", { name: "Codex" });
    fireEvent.click(screen.getAllByRole("button", { name: "Close settings" })[0]!);
    await waitFor(() => expect(history.state).toEqual({ source: "thread" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("slides the full-screen settings page in like a phone page", async () => {
    await page.viewport(390, 844);
    renderDialog();
    await act(async () => {
      runCommand("settings.open");
    });

    // The dialog loads on first use, which can take longer than the default second on a busy machine.
    await waitFor(() => expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull(), { timeout: 10_000 });
    const content = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(content.dataset.state).toBe("open");
    expect(content.textContent).toContain("Settings");
    const animation = content.getAnimations().find(
      (candidate) => (candidate as CSSAnimation).animationName === "page-push-in",
    ) as CSSAnimation | undefined;
    expect(animation).toBeDefined();
    const frames = (animation!.effect as KeyframeEffect).getKeyframes();
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.some((keyframe) => "transform" in keyframe)).toBe(true);
  });

  it("pushes a subsection in over the list and pops it back off", async () => {
    await page.viewport(390, 844);
    renderDialog();
    await act(async () => {
      runCommand("settings.open");
    });

    await waitFor(() => expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull(), { timeout: 10_000 });
    // The list of pages shows first.
    await waitFor(() => expect(screen.getByRole("button", { name: "General" })).toBeDefined());

    // Opening a subsection pushes it in from the right while the list drifts left beneath it.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "General" }));
    });
    await waitFor(() => {
      const names = document.getAnimations().map((a) => (a as CSSAnimation).animationName);
      expect(names).toContain("page-push-in");
      expect(names).toContain("page-push-under");
    });

    // Once the push finishes, only the subsection remains, with its back button.
    await waitFor(() => expect(screen.getByRole("button", { name: "All settings" })).toBeDefined());
    await waitFor(() => {
      const names = document.getAnimations().map((a) => (a as CSSAnimation).animationName);
      expect(names).not.toContain("page-push-under");
    });

    // The back button pops the subsection out to the right while the list drifts back from the left.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "All settings" }));
    });
    await waitFor(() => {
      const names = document.getAnimations().map((a) => (a as CSSAnimation).animationName);
      expect(names).toContain("page-pop-out");
      expect(names).toContain("page-pop-under");
    });

    // Once the pop finishes, only the list remains.
    await waitFor(() => {
      const names = document.getAnimations().map((a) => (a as CSSAnimation).animationName);
      expect(names).not.toContain("page-pop-out");
      expect(names).not.toContain("page-pop-under");
    });
    expect(screen.getByRole("button", { name: "General" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "All settings" })).toBeNull();
  });

  it("does not play a push left over from the desktop layout when the window narrows", async () => {
    await page.viewport(1280, 860);
    renderDialog();
    await act(async () => {
      runCommand("settings.open");
    });
    const sessions = await screen.findByRole("button", { name: /^Sessions/ }, { timeout: 10_000 });
    await act(async () => {
      fireEvent.click(sessions);
    });

    await page.viewport(390, 844);
    await waitFor(() => expect(screen.getByRole("button", { name: "All settings" })).toBeDefined());
    const names = document.getAnimations().map((a) => (a as CSSAnimation).animationName);
    expect(names).not.toContain("page-push-under");
    expect(screen.queryByRole("navigation", { name: "Settings pages" })).toBeNull();
  });
});
