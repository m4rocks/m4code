import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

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

afterEach(() => {
  cleanup();
  useAppStore.setState({ settings: null });
  delete document.documentElement.dataset.theme;
});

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
});
