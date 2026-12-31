import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RpcError } from "@/runtime/rpc";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

/** What the mocked `api.attachTerminal` resolves with. */
interface AttachResult {
  id: string;
  seq: number;
  cols: number;
  rows: number;
  exited: boolean;
  code?: number | null;
  truncated: boolean;
  fromSeq: number;
}

const { mocks } = vi.hoisted(() => {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const instances: Array<{
    writes: string[];
    resets: number;
    onDataCb: ((chunk: string) => void) | null;
    disposed: boolean;
    focused: boolean;
    cols: number;
    rows: number;
  }> = [];
  return {
    mocks: {
      listeners,
      instances,
      fit: vi.fn(),
      proposeDimensions: vi.fn<() => { cols: number; rows: number } | undefined>(() => ({ cols: 80, rows: 24 })),
      terminalInput: vi.fn(() => Promise.resolve(null)),
      resizeTerminal: vi.fn(() => Promise.resolve(null)),
      forgetTerminal: vi.fn(),
      closeTerminal: vi.fn(() => Promise.resolve(null)),
      detachTerminal: vi.fn(() => Promise.resolve(null)),
      attachTerminal: vi.fn((): Promise<AttachResult> =>
        Promise.resolve({ id: "pty", seq: 0, cols: 80, rows: 24, exited: false, truncated: false, fromSeq: 1 }),
      ),
    },
  };
});

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    private record: (typeof mocks.instances)[number];
    constructor() {
      this.record = { writes: [], resets: 0, onDataCb: null, disposed: false, focused: false, cols: 80, rows: 24 };
      mocks.instances.push(this.record);
    }
    loadAddon() {}
    open() {}
    focus() {
      this.record.focused = true;
    }
    write(data: string) {
      this.record.writes.push(data);
    }
    reset() {
      this.record.resets += 1;
      this.record.writes.length = 0;
    }
    hasSelection() {
      return false;
    }
    clearSelection() {}
    attachCustomKeyEventHandler() {}
    onData(cb: (chunk: string) => void) {
      this.record.onDataCb = cb;
      return { dispose: () => {} };
    }
    onResize() {
      return { dispose: () => {} };
    }
    dispose() {
      this.record.disposed = true;
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {
      mocks.fit();
    }
    proposeDimensions() {
      return mocks.proposeDimensions();
    }
  },
}));

vi.mock("@/terminal/links", () => ({
  linkTerminal: vi.fn(),
}));

vi.mock("@/terminal/theme.logic", () => ({
  TERMINAL_FONT_FAMILY: "monospace",
  terminalFontReady: () => Promise.resolve(),
  xtermTheme: () => ({ background: "#121212", foreground: "#f0f0f0" }),
}));

vi.mock("@/runtime/boot", () => ({
  subscribeHostEvents: (listener: (method: string, params: unknown) => void) => {
    mocks.listeners.add(listener);
    return () => {
      mocks.listeners.delete(listener);
    };
  },
}));

vi.mock("@/runtime/api", () => ({
  api: {
    terminalInput: mocks.terminalInput,
    resizeTerminal: mocks.resizeTerminal,
    forgetTerminal: mocks.forgetTerminal,
    closeTerminal: mocks.closeTerminal,
    detachTerminal: mocks.detachTerminal,
    attachTerminal: mocks.attachTerminal,
  },
}));

import { TerminalSurface } from "./TerminalSurface";

function emitEvent(event: unknown) {
  for (const listener of mocks.listeners) listener("event", event);
}

function emitMethod(method: string, params: unknown) {
  for (const listener of mocks.listeners) listener(method, params);
}

/** An environment whose host advertises `terminal-reattach-v1`. */
function reattachHost(id: string): EnvironmentState {
  return { id, welcome: { host: { capabilities: ["terminal-reattach-v1"] } } } as unknown as EnvironmentState;
}

/** A relay environment whose peer list reaches `peerHostId` live, advertising `liveCapabilities`. */
function relayEnvironment(id: string, peerHostId: string, liveCapabilities: string[]): EnvironmentState {
  return {
    id,
    name: id,
    status: "open",
    isLocal: true,
    welcome: { host: { capabilities: ["peer-proxy-v1", "peer-live-v1"] } },
    peers: [
      {
        hostId: peerHostId,
        hostName: peerHostId,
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
      },
    ],
  } as unknown as EnvironmentState;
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
  mocks.instances.length = 0;
  mocks.listeners.clear();
  mocks.fit.mockClear();
  mocks.proposeDimensions.mockReset();
  mocks.proposeDimensions.mockReturnValue({ cols: 80, rows: 24 });
  mocks.terminalInput.mockClear();
  mocks.resizeTerminal.mockClear();
  mocks.forgetTerminal.mockClear();
  mocks.closeTerminal.mockClear();
  mocks.detachTerminal.mockClear();
  mocks.attachTerminal.mockClear();
  mocks.attachTerminal.mockResolvedValue({
    id: "pty",
    seq: 0,
    cols: 80,
    rows: 24,
    exited: false,
    truncated: false,
    fromSeq: 1,
  });
  useAppStore.setState({ environments: {} });
});

afterEach(() => {
  cleanup();
});

describe("TerminalSurface", () => {
  it("buffers early output and exit arriving before open resolves, then flushes in order", async () => {
    let resolveOpen!: (id: string) => void;
    const open = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const onOpen = vi.fn();
    const onExit = vi.fn();

    render(<TerminalSurface open={open} onOpen={onOpen} onExit={onExit} autoFocus />);

    expect(mocks.instances).toHaveLength(1);
    expect(mocks.instances[0].focused).toBe(true);

    emitEvent({ type: "terminal", id: "pty-1", data: "hello " });
    emitEvent({ type: "terminal", id: "pty-1", data: "world" });
    emitEvent({ type: "terminalExit", id: "pty-1", code: 0 });
    expect(mocks.instances[0].writes).toEqual([]);

    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    resolveOpen("pty-1");

    await waitFor(() => expect(onExit).toHaveBeenCalledWith(0, "pty-1"));
    expect(onOpen).toHaveBeenCalledWith("pty-1");
    expect(mocks.instances[0].writes).toEqual(["hello world", "\r\n[exited with code 0]\r\n"]);
    expect(mocks.forgetTerminal).toHaveBeenCalledWith("pty-1");
    expect(mocks.closeTerminal).not.toHaveBeenCalled();
  });

  it("forwards input while running, stops after disconnect, and closes running PTY on unmount", async () => {
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const { rerender, unmount } = render(
      <TerminalSurface open={() => Promise.resolve("pty-2")} onOpen={onOpen} onExit={onExit} connected />,
    );

    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-2"));

    mocks.instances[0].onDataCb?.("ls\r");
    expect(mocks.terminalInput).toHaveBeenCalledWith("pty-2", "ls\r");

    rerender(<TerminalSurface open={() => Promise.resolve("pty-2")} onExit={onExit} connected={false} />);
    expect(onExit).toHaveBeenCalledWith("disconnected", "pty-2");
    expect(mocks.forgetTerminal).toHaveBeenCalledWith("pty-2");

    mocks.terminalInput.mockClear();
    mocks.instances[0].onDataCb?.("ignored");
    expect(mocks.terminalInput).not.toHaveBeenCalled();

    unmount();
    expect(mocks.closeTerminal).not.toHaveBeenCalled();
  });

  it("closes an active PTY when unmounted", async () => {
    const onOpen = vi.fn();
    const { unmount } = render(<TerminalSurface open={() => Promise.resolve("pty-3")} onOpen={onOpen} />);
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-3"));

    unmount();
    expect(mocks.closeTerminal).toHaveBeenCalledWith("pty-3");
  });

  it("retries the same container size after xterm has no cell measurements", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    try {
      mocks.proposeDimensions.mockReturnValue(undefined);
      const open = vi.fn(() => Promise.resolve("pty-fit"));
      const view = (active: boolean) => <TerminalSurface open={open} active={active} />;
      const { rerender } = render(view(true));
      await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      expect(mocks.fit).not.toHaveBeenCalled();

      mocks.proposeDimensions.mockReturnValue({ cols: 80, rows: 24 });
      rerender(view(false));
      rerender(view(true));
      expect(mocks.fit).toHaveBeenCalledTimes(1);
    } finally {
      width.mockRestore();
      height.mockRestore();
    }
  });

  it("opens only one PTY under React StrictMode", async () => {
    const open = vi.fn(() => Promise.resolve("pty-strict"));
    const onOpen = vi.fn();
    render(
      <StrictMode>
        <TerminalSurface open={open} onOpen={onOpen} />
      </StrictMode>,
    );

    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-strict"));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("closes a PTY that resolves after unmount", async () => {
    let resolveOpen!: (id: string) => void;
    const open = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const { unmount } = render(<TerminalSurface open={open} />);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));

    unmount();
    resolveOpen("pty-late");
    await waitFor(() => expect(mocks.closeTerminal).toHaveBeenCalledWith("pty-late"));
  });

  it("writes the formatted error, invokes onError, and unsubscribes when open rejects", async () => {
    const onError = vi.fn();
    render(
      <TerminalSurface
        open={() => Promise.reject(new Error("boom"))}
        onError={onError}
        formatError={(err) => `ERR:${err instanceof Error ? err.message : String(err)}`}
      />,
    );

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(mocks.instances[0].writes).toEqual(["ERR:boom"]);
    expect(mocks.listeners.size).toBe(0);
  });

  it("keeps the terminal alive across a disconnect and reattaches from the last seq", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface
        open={() => Promise.resolve("pty-1")}
        onOpen={onOpen}
        onExit={onExit}
        ownerHostId="local"
        connected={connected}
      />
    );
    const { rerender } = render(view(true));

    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    // The post-open attach pulls anything the PTY drew before this surface listened.
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));

    emitEvent({ type: "terminal", id: "pty-1", data: "a", seq: 1 });
    emitEvent({ type: "terminal", id: "pty-1", data: "b", seq: 2 });
    // A chunk already written is dropped, not drawn twice.
    emitEvent({ type: "terminal", id: "pty-1", data: "b", seq: 2 });
    await waitFor(() => expect(mocks.instances[0].writes).toEqual(["a", "b"]));

    rerender(view(false));

    // The drop does not end the terminal: no exit, no forgotten routing, and a Reconnecting pill instead.
    expect(onExit).not.toHaveBeenCalled();
    expect(mocks.forgetTerminal).not.toHaveBeenCalled();
    expect(screen.queryByText("Reconnecting…")).toBeTruthy();

    // Keys typed while down are dropped, never sent late.
    mocks.terminalInput.mockClear();
    mocks.instances[0].onDataCb?.("ls\r");
    expect(mocks.terminalInput).not.toHaveBeenCalled();

    rerender(view(true));

    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenLastCalledWith("pty-1", 2));
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("resets the scrollback before writing a truncated replay", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface open={() => Promise.resolve("pty-1")} onOpen={onOpen} ownerHostId="local" connected={connected} />
    );
    const { rerender } = render(view(true));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));

    emitEvent({ type: "terminal", id: "pty-1", data: "old", seq: 1 });
    await waitFor(() => expect(mocks.instances[0].writes).toEqual(["old"]));

    // The reconnect attach stays in flight while the replay events arrive.
    let resolveAttach!: (value: AttachResult) => void;
    mocks.attachTerminal.mockImplementation(
      () =>
        new Promise<AttachResult>((resolve) => {
          resolveAttach = resolve;
        }),
    );
    rerender(view(false));
    rerender(view(true));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledTimes(2));
    expect(mocks.attachTerminal).toHaveBeenNthCalledWith(2, "pty-1", 1);

    // Replay arrives before the attach answers: buffered, not written.
    emitEvent({ type: "terminal", id: "pty-1", data: "new", seq: 5, replay: true });
    expect(mocks.instances[0].writes).toEqual(["old"]);

    resolveAttach({ id: "pty-1", seq: 5, cols: 80, rows: 24, exited: false, truncated: true, fromSeq: 5 });
    await waitFor(() => expect(mocks.instances[0].resets).toBe(1));
    // The reset wiped the old scrollback first; the replay was written after it, never before.
    expect(mocks.instances[0].writes).toEqual(["new"]);
  });

  it("ends the terminal with a notice when the attach answers not_found", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface
        open={() => Promise.resolve("pty-1")}
        onOpen={onOpen}
        onExit={onExit}
        ownerHostId="local"
        connected={connected}
      />
    );
    const { rerender } = render(view(true));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));

    // The host restarted (or the detached TTL expired): the terminal is gone.
    mocks.attachTerminal.mockRejectedValue(new RpcError("No such terminal.", "not_found"));
    rerender(view(false));
    rerender(view(true));

    await waitFor(() => expect(onExit).toHaveBeenCalledWith("disconnected", "pty-1"));
    expect(mocks.instances[0].writes.join("")).toContain("gone from the host");
    expect(mocks.forgetTerminal).toHaveBeenCalledWith("pty-1");
  });

  it("ends the terminal when the attach reports it already exited", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface
        open={() => Promise.resolve("pty-1")}
        onOpen={onOpen}
        onExit={onExit}
        ownerHostId="local"
        connected={connected}
      />
    );
    const { rerender } = render(view(true));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));

    mocks.attachTerminal.mockResolvedValue({
      id: "pty-1",
      seq: 4,
      cols: 80,
      rows: 24,
      exited: true,
      code: 3,
      truncated: false,
      fromSeq: 1,
    });
    rerender(view(false));
    rerender(view(true));

    await waitFor(() => expect(onExit).toHaveBeenCalledWith(3, "pty-1"));
    expect(mocks.instances[0].writes.join("")).toContain("exited with code 3");
  });

  it("detaches on unmount, but kills the PTY when the tab was explicitly closed", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    const first = render(
      <TerminalSurface
        open={() => Promise.resolve("pty-1")}
        onOpen={onOpen}
        ownerHostId="local"
        connected
        isClosing={() => false}
      />,
    );
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    first.unmount();
    expect(mocks.detachTerminal).toHaveBeenCalledWith("pty-1");
    expect(mocks.closeTerminal).not.toHaveBeenCalled();

    const onOpen2 = vi.fn();
    const second = render(
      <TerminalSurface
        open={() => Promise.resolve("pty-2")}
        onOpen={onOpen2}
        ownerHostId="local"
        connected
        isClosing={() => true}
      />,
    );
    await waitFor(() => expect(onOpen2).toHaveBeenCalledWith("pty-2"));
    second.unmount();
    expect(mocks.closeTerminal).toHaveBeenCalledWith("pty-2");
    expect(mocks.detachTerminal).toHaveBeenCalledTimes(1);
  });

  it("reattaches a relay-only terminal when the relay's peer advertises terminal-reattach-v1", async () => {
    // The owner host has no environment of its own: only the relay's peer list reaches it.
    useAppStore.setState({
      environments: {
        relay: relayEnvironment("relay", "beta", ["peer-proxy-v1", "peer-live-v1", "terminal-reattach-v1"]),
      },
    });
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface
        open={() => Promise.resolve("pty-r")}
        onOpen={onOpen}
        onExit={onExit}
        ownerHostId="beta"
        connected={connected}
      />
    );
    const { rerender } = render(view(true));

    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-r"));
    // The post-open attach proves the surface read the relay's peer capabilities as reattach support.
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-r", 0));

    rerender(view(false));
    // The drop does not end the relayed terminal: a Reconnecting pill instead, and no exit.
    expect(onExit).not.toHaveBeenCalled();
    expect(screen.queryByText("Reconnecting…")).toBeTruthy();

    rerender(view(true));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledTimes(2));
    expect(onExit).not.toHaveBeenCalled();
  });

  it("reattaches when a mesh.resync notice names its host", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    const onOpen = vi.fn();
    render(<TerminalSurface open={() => Promise.resolve("pty-1")} onOpen={onOpen} ownerHostId="local" connected />);
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("pty-1"));
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));
    mocks.attachTerminal.mockClear();

    // A resync of another host leaves this terminal alone.
    emitMethod("mesh.resync", { hostId: "other" });
    expect(mocks.attachTerminal).not.toHaveBeenCalled();

    // The relay remade its link to this terminal's host: the stream gapped, so reattach and recover.
    emitMethod("mesh.resync", { hostId: "local" });
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));
  });

  it("ends the terminal when the connection drops while its open is still in flight", async () => {
    // No reattach capability: a dropped socket kills the PTY, so an open answering after the drop must not
    // bind the surface to a dead shell.
    let resolveOpen!: (id: string) => void;
    const open = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const onOpen = vi.fn();
    const onExit = vi.fn();
    const view = (connected: boolean) => (
      <TerminalSurface open={open} onOpen={onOpen} onExit={onExit} connected={connected} />
    );
    const { rerender } = render(view(true));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));

    // The connection drops while the host is still starting the PTY: no host id yet, so nothing ends.
    rerender(view(false));
    expect(onExit).not.toHaveBeenCalled();

    resolveOpen("pty-late");
    await waitFor(() => expect(onExit).toHaveBeenCalledWith("disconnected", "pty-late"));
    expect(mocks.forgetTerminal).toHaveBeenCalledWith("pty-late");
    expect(mocks.instances[0].writes.join("")).toContain("the connection to the host dropped");
  });
});

describe("a recovered tab", () => {
  it("attaches from zero so the replay draws its scrollback", async () => {
    useAppStore.setState({ environments: { local: reattachHost("local") } });
    render(<TerminalSurface open={() => Promise.resolve("pty-1")} ownerHostId="local" recoverFromStart />);
    // Output that arrived before the open answered must not push the attach past the saved scrollback.
    emitEvent({ type: "terminal", id: "pty-1", data: "early", seq: 9 });
    await waitFor(() => expect(mocks.attachTerminal).toHaveBeenCalledWith("pty-1", 0));
    // It was not written on its own either: the replay from zero draws everything, exactly once.
    expect(mocks.instances[0].writes).toEqual([]);
    emitEvent({ type: "terminal", id: "pty-1", data: "saved", seq: 1, replay: true });
    emitEvent({ type: "terminal", id: "pty-1", data: "early", seq: 9, replay: true });
    emitEvent({ type: "terminal", id: "pty-1", data: "early", seq: 9, replay: true });
    await waitFor(() => expect(mocks.instances[0].writes).toEqual(["saved", "early"]));
  });
});
