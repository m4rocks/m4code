import "@/ui/theme.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { PlatformProvider } from "@/platform/usePlatform";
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
});
