import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PlatformProvider } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { DEFAULT_LAYOUT, useShellLayout } from "@/shell/layout";

import { TerminalPane } from "./TerminalPane";
import { HOME_SCOPE, useTerminals } from "./tabs.logic";

/**
 * What a focused shell does with a keystroke. xterm asks `attachCustomKeyEventHandler` whether it should handle a
 * key; false hands the key to the app instead. Every readline chord has to stay the shell's.
 */

const fake = vi.hoisted(() => ({
  handlers: [] as ((event: KeyboardEvent) => boolean)[],
  selection: false,
}));

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    loadAddon(): void {}
    open(): void {}
    onData(): { dispose: () => void } {
      return { dispose: () => {} };
    }
    onResize(): { dispose: () => void } {
      return { dispose: () => {} };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
      fake.handlers.push(handler);
    }
    hasSelection(): boolean {
      return fake.selection;
    }
    clearSelection(): void {}
    write(): void {}
    focus(): void {}
    dispose(): void {}
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));

const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";

function press(init: KeyboardEventInit): boolean | undefined {
  const handler = fake.handlers[0];
  expect(handler).toBeDefined();
  // True means the terminal consumes the key; false means it goes to the app.
  return handler?.(new KeyboardEvent("keydown", init));
}

beforeEach(() => {
  Object.defineProperty(navigator, "userAgent", { value: LINUX, configurable: true });
  fake.handlers.length = 0;
  fake.selection = false;
  useTerminals.getState().reset();
  useAppStore.setState({
    projects: [{ id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 }],
    threads: {},
    welcome: null,
  });
  useSelection.setState({ threadId: null });
  useShellLayout.setState(DEFAULT_LAYOUT);
  useTerminals.getState().setOpen(HOME_SCOPE, true);
});

afterEach(() => {
  cleanup();
  useTerminals.getState().reset();
  useAppStore.setState({ projects: [], threads: {}, welcome: null });
  useShellLayout.setState(DEFAULT_LAYOUT);
});

describe("the terminal's keyboard", () => {
  it("gives bash the readline chords", () => {
    render(
      <PlatformProvider platform={null}>
        <TerminalPane />
      </PlatformProvider>,
    );
    expect(fake.handlers).toHaveLength(1);

    const readline = [
      { key: "p", name: "history" },
      { key: "e", name: "end of line" },
      { key: "k", name: "kill to the end" },
      { key: "b", name: "back a character" },
      { key: "w", name: "delete a word" },
    ];
    for (const { key, name } of readline) {
      expect(
        press({ key, code: `Key${key.toUpperCase()}`, ctrlKey: true }),
        `Ctrl+${key.toUpperCase()} (${name})`,
      ).toBe(true);
    }
  });

  it("keeps the palette and the pane toggles for the app", () => {
    render(
      <PlatformProvider platform={null}>
        <TerminalPane />
      </PlatformProvider>,
    );

    expect(press({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(press({ key: "j", code: "KeyJ", ctrlKey: true })).toBe(false);
    expect(press({ key: "b", code: "KeyB", ctrlKey: true, altKey: true })).toBe(false);
  });

  it("hands Ctrl+V to the browser's paste, and Ctrl+C to its copy only over a selection", () => {
    render(
      <PlatformProvider platform={null}>
        <TerminalPane />
      </PlatformProvider>,
    );
    expect(press({ key: "v", code: "KeyV", ctrlKey: true })).toBe(false);
    expect(press({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true })).toBe(false);
    // Nothing selected: Ctrl+C is the shell's interrupt.
    expect(press({ key: "c", code: "KeyC", ctrlKey: true })).toBe(true);
    fake.selection = true;
    expect(press({ key: "c", code: "KeyC", ctrlKey: true })).toBe(false);
  });

  it("reads the clipboard keys by the letter the layout types", () => {
    render(
      <PlatformProvider platform={null}>
        <TerminalPane />
      </PlatformProvider>,
    );
    // Dvorak: QWERTY's V key types K, readline's kill to the end; the period key types V.
    expect(press({ key: "k", code: "KeyV", ctrlKey: true })).toBe(true);
    expect(press({ key: "v", code: "Period", ctrlKey: true })).toBe(false);
  });

  it("does not answer to a plain letter", () => {
    render(
      <PlatformProvider platform={null}>
        <TerminalPane />
      </PlatformProvider>,
    );
    expect(press({ key: "p", code: "KeyP" })).toBe(true);
    expect(press({ key: "j", code: "KeyJ" })).toBe(true);
  });
});
