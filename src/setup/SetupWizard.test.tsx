import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SystemChecks } from "@/protocol/SystemChecks";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { readHarness, writeHarness } from "@/settings/harness/harnessApi";

import { SetupWizard } from "./SetupWizard";

vi.mock("@/settings/harness/harnessApi", () => ({
  readHarness: vi.fn(),
  refreshHarnesses: vi.fn().mockResolvedValue(null),
  writeHarness: vi.fn().mockResolvedValue(null),
  installHarness: vi.fn(),
  signInHarness: vi.fn(),
  signOutHarness: vi.fn(),
}));

vi.mock("@/components/HarnessTerminalDialog", () => ({
  HarnessTerminalDialog: ({ action }: { action: { harness: string; kind: string } | null }) =>
    action ? <div data-testid="setup-terminal-dialog">{`${action.harness}:${action.kind}`}</div> : null,
}));

const SAMPLE_CHECKS: SystemChecks = {
  tools: [
    { id: "git", label: "Git", installed: true, authenticated: null, version: "git version 2.47.0", detail: null },
    { id: "node", label: "Node.js", installed: true, authenticated: null, version: "v26.0.0", detail: null },
    {
      id: "gh",
      label: "GitHub CLI (gh)",
      installed: true,
      authenticated: false,
      version: "gh version 2.65.0",
      detail: "Installed, but not signed in. Run `gh auth login`.",
    },
  ],
  tailscale: {
    installed: true,
    connected: true,
    dnsName: "studio-mac.tail1234.ts.net",
    ipv4: "100.64.0.5",
    httpsUrl: null,
    httpsError: null,
  },
  editors: [
    { id: "vscode", label: "VS Code", available: true, preferred: true },
    { id: "zed", label: "Zed", available: false, preferred: false },
  ],
};

function renderWizard(onComplete = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SetupWizard onComplete={onComplete} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        enabled: true,
        problem: null,
        models: [{ id: "sonnet", name: "Sonnet" }],
        efforts: [],
        permissions: [],
        capabilities: [],
        steering: "queueOnly",
        steeringInterruptsTools: false,
        steeringAcceptsAttachments: false,
        commands: [],
      },
      {
        harness: "codex",
        name: "Codex",
        enabled: false,
        problem: "codex not found on PATH",
        models: [],
        efforts: [],
        permissions: [],
        capabilities: [],
        steering: "queueOnly",
        steeringInterruptsTools: false,
        steeringAcceptsAttachments: false,
        commands: [],
      },
    ],
  });
  vi.mocked(readHarness).mockImplementation(async (harness) => ({
    harness,
    enabled: harness === "claude",
    problem: harness === "codex" ? "codex not found on PATH" : null,
    models: harness === "claude" ? [{ id: "sonnet", name: "Sonnet" }] : [],
    picked: null,
    delegation: { on: true, crossHarness: true, refusal: null },
    claude: null,
    features: [],
    setup:
      harness === "claude"
        ? {
            installed: true,
            executable: "/usr/local/bin/claude",
            authenticated: true,
            account: "dev@example.com",
            installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
            canSignOut: true,
          }
        : {
            installed: false,
            executable: null,
            authenticated: null,
            account: null,
            installCommand: "npm install -g @openai/codex",
            canSignOut: true,
          },
  }));
  vi.spyOn(api, "platformChecks").mockResolvedValue(SAMPLE_CHECKS);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SetupWizard", () => {
  it("offers installation while another check is pending and reports failed checks", async () => {
    const read = vi.mocked(readHarness).getMockImplementation()!;
    vi.mocked(readHarness).mockImplementation((id) => {
      if (id === "claude") return new Promise(() => {});
      if (id === "vibe") return Promise.reject(new Error("Host unavailable"));
      return read(id);
    });
    renderWizard(vi.fn());
    fireEvent.click(screen.getByRole("button", { name: /Get started/i }));
    expect(await screen.findByRole("button", { name: "Install Codex" })).toBeTruthy();
    expect(await screen.findByText(/Host unavailable/)).toBeTruthy();
    expect(screen.queryByText(/agent ready on this machine/)).toBeNull();
  });

  it("does not count an unverified sign-in as ready", async () => {
    const read = vi.mocked(readHarness).getMockImplementation()!;
    vi.mocked(readHarness).mockImplementation(async (id) => {
      const config = await read(id);
      return { ...config, setup: { ...config.setup, authenticated: null, account: null } };
    });
    renderWizard(vi.fn());
    fireEvent.click(screen.getByRole("button", { name: /Get started/i }));
    expect(await screen.findByText("Installed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in to Claude Code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Finish setup" })).toBeNull();
  });

  it("walks through Welcome, Agents, Tools, and Tailscale steps and finishes setup", async () => {
    const onComplete = vi.fn();
    const enableSpy = vi.spyOn(api, "enableTailscaleHttps").mockResolvedValue({
      ...SAMPLE_CHECKS.tailscale,
      httpsUrl: "https://studio-mac.tail1234.ts.net:8734",
    });

    renderWizard(onComplete);

    // Step 1: Welcome
    expect(screen.getByText("Welcome to m4code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Get started/i }));

    // Step 2: Agents
    expect(screen.getByText("Claude Code")).toBeTruthy();
    expect(await screen.findByText("Ready · 1 model")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "Install Codex" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Switch Claude Code account" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install Codex" }));
    expect((await screen.findByTestId("setup-terminal-dialog")).textContent).toBe("codex:install");
    fireEvent.click(screen.getByRole("switch", { name: "Enable Codex" }));
    await waitFor(() => expect(writeHarness).toHaveBeenCalledWith("codex", "enabled_harnesses", ["claude", "codex"], null));
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 3: Tools
    await waitFor(() => expect(screen.getByText("Git")).toBeTruthy());
    expect(screen.getByText("GitHub CLI (gh)")).toBeTruthy();
    expect(screen.getByText("Not signed in")).toBeTruthy();
    expect(screen.getByText("VS Code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 4: Tailscale
    expect(screen.getByText("Remote access via Tailscale")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Enable HTTPS/i }));
    await waitFor(() => expect(enableSpy).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("https://studio-mac.tail1234.ts.net:8734")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /Finish setup/i }));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});
