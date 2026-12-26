import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { useAppStore } from "@/runtime/store";

import { HarnessSection } from "./HarnessSection";
import { readHarness, readHarnessModels, refreshHarnesses, signOutHarness, writeHarness } from "./harnessApi";

vi.mock("./harnessApi", () => ({
  readHarness: vi.fn(),
  refreshHarnesses: vi.fn(),
  writeHarness: vi.fn(),
  readHarnessModels: vi.fn(),
  writeHarnessModels: vi.fn(),
  installHarness: vi.fn(),
  signInHarness: vi.fn(),
  signOutHarness: vi.fn(),
}));

vi.mock("@/components/HarnessTerminalDialog", () => ({
  HarnessTerminalDialog: ({ action }: { action: { harness: string; kind: string } | null }) =>
    action ? <div data-testid="harness-terminal-dialog">{`${action.harness}:${action.kind}`}</div> : null,
}));

const claude: HarnessConfig = {
  harness: "claude",
  enabled: true,
  problem: null,
  models: [
    { id: "opus", name: "Opus" },
    { id: "haiku", name: "Haiku" },
  ],
  picked: null,
  delegation: { on: true, crossHarness: true, refusal: null },
  claude: { chrome: true, hiddenSkills: "dataviz", executable: null, found: "/usr/local/bin/claude", costly: [] },
  features: [
    { label: "Rewind messages", available: true, status: "Supported", reason: null, termsUrl: null },
    {
      label: "Usage readings",
      available: false,
      status: "Restricted by terms",
      reason: "Forbidden by terms.",
      termsUrl: "https://example.com/terms",
    },
  ],
  setup: {
    installed: true,
    executable: "/usr/local/bin/claude",
    authenticated: true,
    account: "dev@example.com",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    canSignOut: true,
  },
};

const codex: HarnessConfig = {
  harness: "codex",
  enabled: true,
  problem: null,
  models: [
    { id: "gpt", name: "GPT" },
    { id: "mini", name: "Mini" },
  ],
  picked: ["gpt"],
  delegation: { on: false, crossHarness: false, refusal: "Codex cannot run as a subagent here." },
  claude: null,
  features: [{ label: "Rewind messages", available: true, status: "Supported", reason: null, termsUrl: null }],
  setup: {
    installed: true,
    executable: "/usr/local/bin/codex",
    authenticated: false,
    account: null,
    installCommand: "npm install -g @openai/codex",
    canSignOut: true,
  },
};

const infos: HarnessInfo[] = [
  {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
  },
  {
    harness: "codex",
    name: "Codex",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
  },
];

let queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Renders with the query cache the page keeps its answers in, shared until `afterEach` starts a new one. */
function render(ui: ReactElement) {
  const wrap = (node: ReactElement) => <QueryClientProvider client={queries}>{node}</QueryClientProvider>;
  const result = renderPlain(wrap(ui));
  return { ...result, rerender: (next: ReactElement) => result.rerender(wrap(next)) };
}

function setup(configs: HarnessConfig[]) {
  vi.mocked(readHarness).mockImplementation(async (harness) => {
    const found = configs.find((config) => config.harness === harness);
    if (found === undefined) throw new Error(`no config for ${harness}`);
    return found;
  });
  vi.mocked(writeHarness).mockResolvedValue(null);
  vi.mocked(refreshHarnesses).mockResolvedValue([]);
  useAppStore.setState({ settings: null, harnesses: infos, usage: [] });
  render(<HarnessSection />);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({ settings: null, harnesses: [], usage: [] });
});

describe("HarnessSection", () => {
  it("reads each harness's real status line", async () => {
    setup([claude, { ...codex, models: [], problem: "codex is not installed" }]);
    await screen.findByText("2 models · can start other agents");
    expect(screen.getByText("Couldn't load models (codex is not installed)")).toBeDefined();
  });

  it("asks the harnesses for their models on the first visit only, and reopens on the kept answers", async () => {
    setup([claude, codex]);
    await screen.findByText("2 models · can start other agents");
    expect(refreshHarnesses).toHaveBeenCalledTimes(1);
    cleanup();
    vi.mocked(readHarness).mockReturnValue(new Promise(() => {}));
    render(<HarnessSection />);
    expect(screen.getByText("2 models · can start other agents")).toBeDefined();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(refreshHarnesses).toHaveBeenCalledTimes(1);
  });

  it("opens a harness on its own page, with the breadcrumb and every declared feature", async () => {
    setup([claude, codex]);
    fireEvent.click(await screen.findByRole("button", { name: "Configure Claude Code" }));

    expect(screen.getByRole("button", { name: "Back to Agents" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Claude Code", level: 2 })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Enable Claude Code" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: "Claude in Chrome" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByLabelText("Hidden skills")).toHaveProperty("value", "dataviz");
    expect(screen.getByText("2 of 2 on")).toBeDefined();
    expect(screen.getByText("Forbidden by terms.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Terms of service" }).getAttribute("href")).toBe("https://example.com/terms");
    expect(screen.getByText("Usage readings")).toBeDefined();
  });

  it("keeps a disabled agent to its name and enable switch", async () => {
    setup([claude, { ...codex, enabled: false, models: [], problem: "codex is not installed" }]);
    expect(await screen.findByRole("switch", { name: "Enable Codex" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Configure Codex" })).toBeNull();
    expect(screen.queryByText("codex is not installed")).toBeNull();
  });

  it("disables the delegation switch with the adapter's refusal", async () => {
    setup([claude, codex]);
    fireEvent.click(await screen.findByRole("button", { name: "Configure Codex" }));

    const delegation = screen.getByRole("switch", { name: "Start other agents" });
    expect(delegation).toHaveProperty("disabled", true);
    expect(delegation.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Codex cannot run as a subagent here.")).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Claude Code", level: 2 })).toBeNull();
  });

  it("picks the model group whose limits the usage displays follow, per harness", async () => {
    setup([claude, codex]);
    useAppStore.setState({
      usage: [
        { harness: "claude", id: "claude-models-five_hour", label: "Claude Models 5-hour", usedPct: 80, resetsAt: null, windowDurationMins: 300, checkedAt: 0, pace: { kind: "unknown" } },
        { harness: "claude", id: "gemini-models-five_hour", label: "Gemini Models 5-hour", usedPct: 20, resetsAt: null, windowDurationMins: 300, checkedAt: 0, pace: { kind: "unknown" } },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Configure Claude Code" }));
    const usageGroup = screen.getByRole("combobox", { name: "Usage model group" });
    expect(usageGroup.textContent).toContain("All model groups");
    fireEvent.click(usageGroup);
    expect(screen.getByRole("option", { name: "All model groups" })).toBeDefined();
    fireEvent.click(screen.getByRole("option", { name: "Gemini Models" }));
    await waitFor(() => expect(writeHarness).toHaveBeenCalledWith("claude", "usage_group", "gemini-models", undefined));
  });

  it("writes the switch that was flipped", async () => {
    setup([claude, codex]);
    fireEvent.click(await screen.findByRole("button", { name: "Configure Claude Code" }));
    fireEvent.click(screen.getByRole("switch", { name: "Claude in Chrome" }));
    await waitFor(() => expect(writeHarness).toHaveBeenCalledWith("claude", "chrome_default", false, undefined));
    fireEvent.click(screen.getByRole("switch", { name: "Start other agents" }));
    await waitFor(() =>
      expect(writeHarness).toHaveBeenCalledWith("claude", "claude_subagents.cross_harness", false, undefined),
    );
  });

  it("switches a harness off from the list", async () => {
    setup([claude, codex]);
    await screen.findByRole("button", { name: "Configure Claude Code" });
    fireEvent.click(screen.getByRole("switch", { name: "Disable Claude Code" }));
    await waitFor(() => expect(writeHarness).toHaveBeenCalledWith("claude", "enabled_harnesses", ["codex"], undefined));
  });

  it("offers install, sign in, switch account, and sign out actions", async () => {
    vi.mocked(signOutHarness).mockResolvedValue(null);
    setup([
      claude,
      {
        ...codex,
        setup: { ...codex.setup, installed: false, executable: null, authenticated: null },
      },
    ]);

    // Uninstalled harness offers Install from the list.
    fireEvent.click(await screen.findByRole("button", { name: "Install Codex" }));
    expect((await screen.findByTestId("harness-terminal-dialog")).textContent).toBe("codex:install");

    // Signed-in harness detail offers Switch account and Sign out.
    fireEvent.click(screen.getByRole("button", { name: "Configure Claude Code" }));
    expect(screen.getByText("Signed in as dev@example.com.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Switch Claude Code account" }));
    expect((await screen.findByTestId("harness-terminal-dialog")).textContent).toBe("claude:switchAccount");

    fireEvent.click(screen.getByRole("button", { name: "Sign out of Claude Code" }));
    await waitFor(() => expect(signOutHarness).toHaveBeenCalledWith("claude", undefined));
  });

  it("disables the models picker when a harness failed to initialize or has no models loaded", async () => {
    setup([
      { ...claude, models: [], picked: ["opus", "sonnet", "haiku"], problem: "Sign in to Claude Code first." },
      { ...codex, models: [], picked: ["gpt"], problem: null },
    ]);
    await screen.findByText("Couldn't load models (Sign in to Claude Code first.)");
    expect(screen.queryByText("opus · sonnet · haiku")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Configure Claude Code" }));
    const claudePicker = screen.getByRole("button", { name: "Choose Claude Code's models" });
    expect(claudePicker).toHaveProperty("disabled", true);
    expect(claudePicker.textContent).toContain("Couldn't load");

    fireEvent.click(screen.getByRole("button", { name: "Back to Agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Configure Codex" }));
    const codexPicker = screen.getByRole("button", { name: "Choose Codex's models" });
    expect(codexPicker).toHaveProperty("disabled", true);
    expect(codexPicker.textContent).toContain("None loaded");
  });

  it("reads and writes against the selected remote desktop and reports when it is offline", async () => {
    vi.mocked(readHarness).mockImplementation(async (harness) => (harness === "claude" ? claude : codex));
    vi.mocked(writeHarness).mockResolvedValue(null);
    vi.mocked(refreshHarnesses).mockResolvedValue([]);

    useAppStore.getState().upsertEnvironment({
      id: "remote-mac",
      name: "MacBook Pro",
      url: "wss://mac.tailnet.ts.net:8734/ws",
      isLocal: false,
      status: "offline",
      harnesses: infos,
    });

    const { rerender } = render(<HarnessSection key="remote-mac" hostId="remote-mac" />);
    expect(screen.getByText(/MacBook Pro is currently offline/)).toBeDefined();
    expect(readHarness).not.toHaveBeenCalled();

    useAppStore.getState().setEnvironmentStatus("remote-mac", "open");
    rerender(<HarnessSection key="remote-mac" hostId="remote-mac" />);
    await waitFor(() => expect(readHarness).toHaveBeenCalledWith("claude", "remote-mac"));

    fireEvent.click(await screen.findByRole("button", { name: "Configure Claude Code" }));
    fireEvent.click(screen.getByRole("switch", { name: "Enable Claude Code" }));
    await waitFor(() => expect(writeHarness).toHaveBeenCalledWith("claude", "enabled_harnesses", ["codex"], "remote-mac"));
  });

  it("keeps known models on the list and in the picker while a check runs or failed, and offers Try again", async () => {
    vi.mocked(readHarnessModels).mockResolvedValue([
      { id: "opus", name: "Opus", picked: true, offered: true },
      { id: "haiku", name: "Haiku", picked: true, offered: true },
    ]);
    setup([{ ...claude, checking: true, modelsError: null }, codex]);
    expect(await screen.findByText("2 models · can start other agents · checking models…")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Configure Claude Code" }));
    expect(await screen.findByText("Checking Claude Code's models…")).toBeDefined();
    const checkingPicker = screen.getByRole("button", { name: "Choose Claude Code's models" });
    expect(checkingPicker).toHaveProperty("disabled", false);
    fireEvent.click(checkingPicker);
    expect(await screen.findByRole("option", { name: /Opus/ })).toBeDefined();
    expect(screen.getByText("Checking models…")).toBeDefined();

    cleanup();
    vi.mocked(refreshHarnesses).mockClear();
    vi.mocked(readHarnessModels).mockResolvedValue([
      { id: "opus", name: "Opus", picked: true, offered: true },
      { id: "haiku", name: "Haiku", picked: true, offered: true },
    ]);
    setup([{ ...claude, checking: false, modelsError: "claude-acp didn't answer within 60 seconds" }, codex]);
    expect(
      await screen.findByText("2 models · can start other agents · couldn't refresh (claude-acp didn't answer within 60 seconds)"),
    ).toBeDefined();
    const retry = await screen.findByRole("button", { name: "Try again for Claude Code" });
    fireEvent.click(retry);
    await waitFor(() => expect(refreshHarnesses).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Configure Claude Code" }));
    expect(
      await screen.findByText("Couldn't refresh Claude Code's models: claude-acp didn't answer within 60 seconds. Showing the last known list."),
    ).toBeDefined();
    const failedPicker = screen.getByRole("button", { name: "Choose Claude Code's models" });
    expect(failedPicker).toHaveProperty("disabled", false);
    fireEvent.click(failedPicker);
    expect(await screen.findByRole("option", { name: /Opus/ })).toBeDefined();
    expect(
      screen.getByText("Couldn't refresh models: claude-acp didn't answer within 60 seconds. Showing the last known list."),
    ).toBeDefined();
  });

  it("shows checking for an enabled agent with no models yet", async () => {
    setup([{ ...claude, models: [], picked: null, checking: true, modelsError: null }, codex]);
    expect(await screen.findByText("Checking models…")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Configure Claude Code" }));
    expect(await screen.findByText("Checking Claude Code's models…")).toBeDefined();
    const picker = screen.getByRole("button", { name: "Choose Claude Code's models" });
    expect(picker).toHaveProperty("disabled", true);
    expect(picker.textContent).toContain("Checking models…");
  });

  it("loads each harness independently and disables turning off the last enabled harness", async () => {
    vi.mocked(readHarness).mockImplementation((harness) => {
      if (harness === "claude") return Promise.resolve({ ...claude, enabled: true });
      return Promise.reject(new Error("Probe timed out"));
    });
    vi.mocked(refreshHarnesses).mockResolvedValue([]);
    // Codex is genuinely switched off on the host, so Claude is the last enabled harness even though its own
    // settings read failed.
    useAppStore.setState({
      settings: null,
      harnesses: [infos[0]!, { ...infos[1]!, enabled: false }],
    });
    render(<HarnessSection />);

    expect(await screen.findByText("2 models · can start other agents")).toBeDefined();
    expect(await screen.findByText(/Probe timed out/)).toBeDefined();
    expect(screen.getByRole("switch", { name: "Disable Claude Code" })).toHaveProperty("disabled", true);
  });

  it("preserves an enabled harness whose settings read failed when another is toggled", async () => {
    vi.mocked(readHarness).mockImplementation(async (harness) => {
      if (harness === "codex") throw new Error("offline");
      return { ...claude, enabled: false };
    });
    vi.mocked(writeHarness).mockResolvedValue(null);
    vi.mocked(refreshHarnesses).mockResolvedValue([]);
    // The host still lists Codex as enabled; only its own settings read fails.
    useAppStore.setState({ settings: null, harnesses: [{ ...infos[0]!, enabled: false }, infos[1]!] });
    render(<HarnessSection />);

    await screen.findByText(/Couldn't read settings/);
    fireEvent.click(await screen.findByRole("switch", { name: "Enable Claude Code" }));
    expect(vi.mocked(writeHarness).mock.calls[0]?.[2]).toContain("codex");
  });
});
