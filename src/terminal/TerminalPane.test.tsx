import { cleanup, act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";

import { HOME_SCOPE, useTerminals } from "./tabs.logic";
import { TerminalPane } from "./TerminalPane";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    openTerminal: vi.fn(
      (_cwd: string, _cols: number, _rows: number, _owner?: string | null, _clientTerminalId?: string) =>
        Promise.resolve({ id: "host-1" }),
    ),
    terminalInput: vi.fn(() => Promise.resolve(null)),
    resizeTerminal: vi.fn(() => Promise.resolve(null)),
    forgetTerminal: vi.fn(),
    closeTerminal: vi.fn(() => Promise.resolve(null)),
    detachTerminal: vi.fn(() => Promise.resolve(null)),
    attachTerminal: vi.fn(() =>
      Promise.resolve({ id: "host-1", seq: 0, cols: 80, rows: 24, exited: false, truncated: false, fromSeq: 1 }),
    ),
    dataCallbacks: [] as Array<(chunk: string) => void>,
  },
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    loadAddon() {}
    open() {}
    focus() {}
    write() {}
    hasSelection() {
      return false;
    }
    clearSelection() {}
    attachCustomKeyEventHandler() {}
    onData(cb: (chunk: string) => void) {
      mocks.dataCallbacks.push(cb);
      return { dispose: () => {} };
    }
    onResize() {
      return { dispose: () => {} };
    }
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));

vi.mock("@/terminal/links", () => ({ linkTerminal: vi.fn() }));

vi.mock("@/terminal/theme.logic", () => ({
  TERMINAL_FONT_FAMILY: "monospace",
  terminalFontReady: () => Promise.resolve(),
  xtermTheme: () => ({ background: "#121212", foreground: "#f0f0f0" }),
}));

vi.mock("@/runtime/boot", () => ({
  subscribeHostEvents: () => () => {},
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    activeSessionHostId: () => "local",
    api: {
      ...actual.api,
      openTerminal: mocks.openTerminal,
      terminalInput: mocks.terminalInput,
      resizeTerminal: mocks.resizeTerminal,
      forgetTerminal: mocks.forgetTerminal,
      closeTerminal: mocks.closeTerminal,
      detachTerminal: mocks.detachTerminal,
      attachTerminal: mocks.attachTerminal,
    },
  };
});

function project(id: string, path: string): Project {
  return { id, name: id, path, branch: null, remote: null, trusted: true, addedAt: 1 };
}

function environment(id: string, projects: Project[]): EnvironmentState {
  return {
    id,
    name: id,
    url: "",
    address: null,
    isLocal: id === "local",
    status: "open",
    welcome: null,
    lastError: null,
    projects,
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
  };
}

/** An environment whose host advertises `terminal-reattach-v1`. */
function reattachEnvironment(id: string, projects: Project[]): EnvironmentState {
  return {
    ...environment(id, projects),
    welcome: { host: { capabilities: ["terminal-reattach-v1"] } },
  } as unknown as EnvironmentState;
}

/** A live, linked, single-hop peer as a relay reports it, advertising `liveCapabilities`. */
function livePeer(hostId: string, liveCapabilities: string[]) {
  return {
    hostId,
    hostName: hostId,
    address: "",
    linked: true,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    clients: [],
    threads: [],
    live: true,
    liveCapabilities,
  };
}

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!window.matchMedia) {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  }
});

beforeEach(() => {
  // mockReset, not mockClear: a test's mockImplementation must not leak into the next test.
  mocks.openTerminal.mockReset();
  mocks.openTerminal.mockResolvedValue({ id: "host-1" });
  mocks.attachTerminal.mockReset();
  mocks.attachTerminal.mockResolvedValue({
    id: "host-1",
    seq: 0,
    cols: 80,
    rows: 24,
    exited: false,
    truncated: false,
    fromSeq: 1,
  });
  mocks.closeTerminal.mockClear();
  mocks.detachTerminal.mockClear();
  mocks.terminalInput.mockClear();
  mocks.dataCallbacks.length = 0;
  useSelection.setState({ threadId: null });
  useNewSessionTarget.setState({
    hostId: null,
    projectId: null,
    explicitHost: false,
    explicitProject: false,
    attachmentHostId: null,
    picked: {},
  });
  useTerminals.getState().reset();
  useTerminals.getState().setOpen(HOME_SCOPE, true);
  useAppStore.setState({
    threads: {},
    details: {},
    projects: [],
    environments: {},
    primaryHostId: null,
    activeSessionHostId: null,
    threadHosts: {},
    projectHosts: {},
  });
});

afterEach(() => cleanup());

describe("TerminalPane", () => {
  it("closes a tab on middle-click only, never on right-click", async () => {
    useAppStore.setState({
      primaryHostId: "local",
      environments: { local: environment("local", [project("p-local", "/work/app")]) },
    });
    render(<TerminalPane />);
    const tab = await screen.findByRole("tab", { name: "Terminal 1" });
    const auxClick = (button: number) =>
      fireEvent(tab, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button }));

    auxClick(2);
    expect(screen.getByRole("tab", { name: "Terminal 1" })).toBeTruthy();

    auxClick(1);
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Terminal 1" })).toBeNull());
  });

  it("opens the Home terminal in the folder of the host it connects to, not another desktop's", async () => {
    // The merged project list leads with the other desktop's folder; the Home terminal's shell runs on "local".
    useAppStore.setState({
      primaryHostId: "local",
      projects: [project("p-remote", "/remote/desktop/app"), project("p-local", "/work/app")],
      projectHosts: { "p-remote": "remote", "p-local": "local" },
      environments: {
        local: environment("local", [project("p-local", "/work/app")]),
        remote: environment("remote", [project("p-remote", "/remote/desktop/app")]),
      },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });

    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/work/app", 80, 24, "local", expect.any(String)),
    );
  });

  it("reopens the Home terminal on the new host, in the new host's folder, when a device is picked", async () => {
    // The two desktops have different folders: the shell must follow both the host and the folder.
    let nextId = 0;
    mocks.openTerminal.mockImplementation((_cwd, _cols, _rows, owner) =>
      Promise.resolve({ id: `term-${owner}-${++nextId}` }),
    );
    useAppStore.setState({
      primaryHostId: "local",
      environments: {
        local: environment("local", [project("p-local", "C:\\work\\app")]),
        remote: environment("remote", [project("p-remote", "/Users/dev/app")]),
      },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });

    // The first shell opens on the primary host, in its folder.
    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("C:\\work\\app", 80, 24, "local", expect.any(String)),
    );
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);

    // The user picks the other desktop in the new-session composer.
    useNewSessionTarget.getState().setHost("remote");

    // The old shell is closed and a new one opens on the new host, in the new host's folder.
    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/Users/dev/app", 80, 24, "remote", expect.any(String)),
    );
    expect(mocks.openTerminal).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(mocks.closeTerminal).toHaveBeenCalledWith("term-local-1"));
  });

  it("keeps the Home terminal on its host when a session on another host is selected", async () => {
    // Regression guard: selecting a session sets activeSessionHostId, which must not move hidden Home shells.
    let nextId = 0;
    mocks.openTerminal.mockImplementation((_cwd, _cols, _rows, owner) =>
      Promise.resolve({ id: `term-${owner}-${++nextId}` }),
    );
    useAppStore.setState({
      primaryHostId: "local",
      environments: {
        local: environment("local", [project("p-local", "/work/app")]),
        remote: environment("remote", [project("p-remote", "/work/app")]),
      },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });

    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/work/app", 80, 24, "local", expect.any(String)),
    );
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);

    // Selecting a session on the other host sets activeSessionHostId (selection.ts) — the Home shell must stay put.
    useSelection.setState({ threadId: "t-remote" });
    useAppStore.setState({ activeSessionHostId: "remote", threadHosts: { "t-remote": "remote" } });

    // Give the effect a chance to fire if it were wrongly wired to activeSessionHostId.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);
  });

  it("keeps the Home terminal when the host auto-latches without an explicit pick", async () => {
    // Regression guard: an auto-latched host (disconnect fallback) must not move shells or discard scrollback.
    let nextId = 0;
    mocks.openTerminal.mockImplementation((_cwd, _cols, _rows, owner) =>
      Promise.resolve({ id: `term-${owner}-${++nextId}` }),
    );
    useAppStore.setState({
      primaryHostId: "local",
      environments: {
        local: environment("local", [project("p-local", "/work/app")]),
        remote: environment("remote", [project("p-remote", "/work/app")]),
      },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });

    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/work/app", 80, 24, "local", expect.any(String)),
    );
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);

    // The host auto-latches to "remote" (explicitHost: false) — shells must stay on "local".
    useNewSessionTarget.setState({ hostId: "remote", explicitHost: false });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);
  });

  it("kills the PTY when a tab is explicitly closed on a reattach host", async () => {
    useAppStore.setState({
      primaryHostId: "local",
      environments: { local: reattachEnvironment("local", [project("p-local", "/work/app")]) },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });
    // The surface has its host terminal id once the post-open attach has gone out.
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Close Terminal 1" }));

    await waitFor(() => expect(screen.queryByRole("tab", { name: "Terminal 1" })).toBeNull());
    expect(mocks.closeTerminal).toHaveBeenCalledWith("host-1");
    expect(mocks.detachTerminal).not.toHaveBeenCalled();
  });

  it("detaches a running shell when the whole pane unmounts on a reattach host", async () => {
    useAppStore.setState({
      primaryHostId: "local",
      environments: { local: reattachEnvironment("local", [project("p-local", "/work/app")]) },
    });
    const { unmount } = render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalled());

    unmount();

    expect(mocks.detachTerminal).toHaveBeenCalledWith("host-1");
    expect(mocks.closeTerminal).not.toHaveBeenCalled();
  });

  it("kills a replaced shell and opens the new one with a fresh clientTerminalId on a reattach host", async () => {
    let nextId = 0;
    mocks.openTerminal.mockImplementation((_cwd, _cols, _rows, owner) =>
      Promise.resolve({ id: `term-${owner}-${++nextId}` }),
    );
    useAppStore.setState({
      primaryHostId: "local",
      environments: {
        local: reattachEnvironment("local", [project("p-local", "C:\\work\\app")]),
        remote: reattachEnvironment("remote", [project("p-remote", "/Users/dev/app")]),
      },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });
    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("C:\\work\\app", 80, 24, "local", expect.any(String)),
    );

    // The user picks the other desktop: the old shell is replaced, not left running detached.
    useNewSessionTarget.getState().setHost("remote");

    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/Users/dev/app", 80, 24, "remote", expect.any(String)),
    );
    await waitFor(() => expect(mocks.closeTerminal).toHaveBeenCalledWith("term-local-1"));
    expect(mocks.detachTerminal).not.toHaveBeenCalled();

    // A replaced shell gets a fresh clientTerminalId, so the open cannot take over the old PTY.
    const clientIds = mocks.openTerminal.mock.calls.map((call) => call[4]);
    expect(clientIds[0]).toBeTruthy();
    expect(clientIds[1]).toBeTruthy();
    expect(clientIds[1]).not.toBe(clientIds[0]);
  });

  it("keeps a relay-only terminal interactive and reattachable while a live relay reaches its host", async () => {
    // The owner host has no socket of its own; only the local relay's peer list reaches it, live.
    const relay = {
      ...environment("local", []),
      welcome: { host: { capabilities: ["peer-proxy-v1", "peer-live-v1"] } },
      peers: [livePeer("remote", ["peer-proxy-v1", "peer-live-v1", "terminal-reattach-v1"])],
    } as unknown as EnvironmentState;
    const remote = { ...environment("remote", []), status: "offline" } as EnvironmentState;
    useSelection.setState({ threadId: "t-remote" });
    useTerminals.getState().setOpen("t-remote", true);
    useAppStore.setState({
      primaryHostId: "local",
      activeSessionHostId: "remote",
      threads: { "t-remote": { id: "t-remote", cwd: "/work/app", closedAt: null } as unknown as ThreadSummary },
      threadHosts: { "t-remote": "remote" },
      environments: { local: relay, remote },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });

    await waitFor(() =>
      expect(mocks.openTerminal).toHaveBeenCalledWith("/work/app", 80, 24, "remote", expect.any(String)),
    );
    // The surface read the relay's peer capabilities as reattach support: it attached after opening.
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalled());

    // Connected through the relay: no Reconnecting pill, and typed input reaches the shell.
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    mocks.dataCallbacks[0]?.("ls\r");
    expect(mocks.terminalInput).toHaveBeenCalledWith("host-1", "ls\r");
  });

  it("ends a shell whose open answers after its host connection dropped", async () => {
    let resolveOpen!: (value: { id: string }) => void;
    mocks.openTerminal.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    );
    useAppStore.setState({
      primaryHostId: "local",
      environments: { local: environment("local", [project("p-local", "/work/app")]) },
    });
    render(<TerminalPane />);
    await screen.findByRole("tab", { name: "Terminal 1" });
    await waitFor(() => expect(mocks.openTerminal).toHaveBeenCalledTimes(1));

    // The host connection drops while the shell is still starting.
    useAppStore.setState((state) => ({
      environments: { ...state.environments, local: { ...state.environments.local!, status: "offline" } },
    }));
    await act(async () => {});
    resolveOpen({ id: "host-1" });

    // The surface ends instead of binding to the dead PTY, and the tab shows the shell was lost with its
    // connection: the restart button waits for the device.
    await screen.findByRole("button", { name: "Waiting for the device…" });
  });
});
