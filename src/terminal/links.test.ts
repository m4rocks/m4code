import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { TOUCH_QUERY } from "@/hooks/useMediaQuery";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(() => Promise.resolve()),
  webLinksHandler: null as ((event: MouseEvent, uri: string) => void) | null,
  isMac: false,
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, uri: string) => void) {
      mocks.webLinksHandler = handler;
    }
  },
}));

vi.mock("@/platform", () => ({
  getPlatform: () => Promise.resolve({ openExternal: mocks.openExternal }),
}));

vi.mock("@/shell/commands/keybindings", () => ({
  isMac: () => mocks.isMac,
}));

import { linkTerminal } from "./links";

function createFakeTerminal() {
  return {
    loadAddon: vi.fn(),
    options: {} as { linkHandler?: { activate: (event: MouseEvent, uri: string) => void } },
  };
}

function stubTouch(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === TOUCH_QUERY ? matches : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("linkTerminal", () => {
  beforeEach(() => {
    mocks.openExternal.mockClear();
    mocks.webLinksHandler = null;
    mocks.isMac = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requires Ctrl+click on desktop and ignores plain clicks", async () => {
    stubTouch(false);
    const term = createFakeTerminal();
    linkTerminal(term as unknown as Terminal);
    await Promise.resolve();

    const plainClick = new MouseEvent("click");
    term.options.linkHandler?.activate(plainClick, "https://example.com");
    mocks.webLinksHandler?.(plainClick, "https://example.com/web");
    expect(mocks.openExternal).not.toHaveBeenCalled();

    const ctrlClick = new MouseEvent("click", { ctrlKey: true });
    term.options.linkHandler?.activate(ctrlClick, "https://example.com");
    mocks.webLinksHandler?.(ctrlClick, "https://example.com/web");
    expect(mocks.openExternal).toHaveBeenCalledTimes(2);
    expect(mocks.openExternal).toHaveBeenNthCalledWith(1, "https://example.com");
    expect(mocks.openExternal).toHaveBeenNthCalledWith(2, "https://example.com/web");
  });

  it("requires Command+click on macOS desktop", async () => {
    stubTouch(false);
    mocks.isMac = true;
    const term = createFakeTerminal();
    linkTerminal(term as unknown as Terminal);
    await Promise.resolve();

    term.options.linkHandler?.activate(new MouseEvent("click", { ctrlKey: true }), "https://example.com");
    expect(mocks.openExternal).not.toHaveBeenCalled();

    term.options.linkHandler?.activate(new MouseEvent("click", { metaKey: true }), "https://example.com");
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com");
  });

  it("opens links on a plain tap on mobile/touch without Ctrl or Command", async () => {
    stubTouch(true);
    const term = createFakeTerminal();
    linkTerminal(term as unknown as Terminal);
    await Promise.resolve();

    const plainTap = new MouseEvent("click");
    term.options.linkHandler?.activate(plainTap, "https://auth.example.com");
    mocks.webLinksHandler?.(plainTap, "https://auth.example.com/osc");

    // Called synchronously inside the gesture (before any microtask flush) so mobile popup blockers allow it.
    expect(mocks.openExternal).toHaveBeenCalledTimes(2);
    expect(mocks.openExternal).toHaveBeenNthCalledWith(1, "https://auth.example.com");
    expect(mocks.openExternal).toHaveBeenNthCalledWith(2, "https://auth.example.com/osc");
  });
});
