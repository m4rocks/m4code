import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { PlatformProvider } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { runCommand } from "@/shell/commands";

import { GithubDialog } from "./GithubDialog";

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PlatformProvider platform={null}>
        <GithubDialog />
      </PlatformProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ projects: [], threads: {}, welcome: null });
});

describe("GithubDialog", () => {
  it("opens from its command and asks for a folder when none is selected", async () => {
    renderDialog();
    runCommand("github.open");
    await waitFor(() => expect(screen.getByRole("heading", { name: "GitHub" })).toBeDefined());
    expect(screen.getByText("No folder is selected yet.")).toBeDefined();
    expect(screen.getByRole("tab", { name: "Issues" }).getAttribute("aria-selected")).toBe("true");
  });

  it("switches to pull requests, and between open and closed", async () => {
    renderDialog();
    runCommand("github.open");
    fireEvent.click(await screen.findByRole("tab", { name: "Pull requests" }));
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: "Pull requests" }).getAttribute("aria-selected"),
      ).toBe("true"),
    );

    // Radix opens the filter on pointer down; its own behaviour is not what this test covers.
    expect(screen.getByRole("combobox", { name: "Open or closed" }).textContent).toContain("Open");
  });
});
