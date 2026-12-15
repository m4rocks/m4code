import { cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const instances: Array<{
    writes: string[];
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
      terminalInput: vi.fn(() => Promise.resolve(null)),
      resizeTerminal: vi.fn(() => Promise.resolve(null)),
      forgetTerminal: vi.fn(),
      closeTerminal: vi.fn(() => Promise.resolve(null)),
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
      this.record = { writes: [], onDataCb: null, disposed: false, focused: false, cols: 80, rows: 24 };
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
    fit() {}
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
  },
}));

import { TerminalSurface } from "./TerminalSurface";

function emitEvent(event: unknown) {
  for (const listener of mocks.listeners) listener("event", event);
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
  mocks.terminalInput.mockClear();
  mocks.resizeTerminal.mockClear();
  mocks.forgetTerminal.mockClear();
  mocks.closeTerminal.mockClear();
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
});
