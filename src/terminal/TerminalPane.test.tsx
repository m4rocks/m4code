import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Project } from "@/protocol/Project";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { HOME_SCOPE, useTerminals } from "./tabs.logic";
import { TerminalPane } from "./TerminalPane";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    openTerminal: vi.fn((_cwd: string, _cols: number, _rows: number, _owner?: string | null) =>
      Promise.resolve({ id: "host-1" }),
    ),
    terminalInput: vi.fn(() => Promise.resolve(null)),
    resizeTerminal: vi.fn(() => Promise.resolve(null)),
    forgetTerminal: vi.fn(),
    closeTerminal: vi.fn(() => Promise.resolve(null)),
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
    onData() {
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
    projects,
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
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
  mocks.openTerminal.mockClear();
  useSelection.setState({ threadId: null });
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
      expect(mocks.openTerminal).toHaveBeenCalledWith("/work/app", 80, 24, "local"),
    );
  });
});
