import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";

import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import type { Event } from "@/protocol/Event";
import { api } from "@/runtime/api";
import { subscribeHostEvents } from "@/runtime/boot";
import { appTakesKeyFromTerminal, isMac, keyOfCode } from "@/shell/commands/keybindings";

import { linkTerminal } from "./links";
import { TerminalKeys, withCtrl } from "./TerminalKeys";
import { TERMINAL_FONT_FAMILY, terminalFontReady, xtermTheme } from "./theme.logic";

// Loaded only when a terminal opens, so it holds that terminal back until its face is in (`terminalFontReady`).
await terminalFontReady(13);

/** Characters kept for a terminal whose RPC response has not arrived yet. */
const MAX_PENDING = 64_000;

function ignoreHostFailure(): void {
  // A process that has already exited cannot take input; a closed terminal cannot be resized.
}

function cssTheme() {
  const style = getComputedStyle(document.documentElement);
  return xtermTheme((name) => style.getPropertyValue(name));
}

/**
 * Fits the terminal to its container, unless the container has no size: a collapsed pane would fit to a couple of
 * columns and make the process reflow everything it has drawn into them.
 */
function fitQuietly(addon: FitAddon, element: HTMLElement | null): void {
  if (element === null || element.clientWidth === 0 || element.clientHeight === 0) return;
  try {
    addon.fit();
  } catch {
    // The next ResizeObserver tick fits it once the container has been measured.
  }
}

/**
 * Whether a keystroke is the clipboard's rather than the terminal's, outside macOS where Command already copies and
 * pastes. Handing it back to the browser lets its own copy or paste event reach xterm, which copies the selection
 * or types the clipboard in. Ctrl+C copies only while something is selected; otherwise it interrupts, as in VS Code.
 */
function clipboardKey(event: KeyboardEvent, hasSelection: boolean): "copy" | "paste" | null {
  if (isMac() || !event.ctrlKey || event.altKey || event.metaKey) return null;
  // The letter the layout types, as the app's own shortcuts read it: on Dvorak the key where QWERTY has V types K,
  // which is readline's. Shift can rewrite `event.key`, so only then does the physical key decide.
  const key = event.shiftKey ? (keyOfCode(event.code) ?? event.key.toLowerCase()) : event.key.toLowerCase();
  if (key === "v") return "paste";
  if (key === "c" && !event.shiftKey && hasSelection) return "copy";
  return null;
}

/** Re-themes on a `data-theme` change or a system appearance change; returns the uninstaller. */
function observeTheme(apply: () => void): () => void {
  const mutation = new MutationObserver(apply);
  mutation.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", apply);
  return () => {
    mutation.disconnect();
    media.removeEventListener("change", apply);
  };
}

/** Default notice written into the terminal when the host process exits or the connection drops. */
export function defaultExitNotice(code: number | null | "disconnected"): string {
  const reason =
    code === "disconnected"
      ? "the connection to the host dropped, which closed this terminal"
      : code === null
        ? "the process ended"
        : `exited with code ${code}`;
  return `\r\n[${reason}]\r\n`;
}

export interface TerminalSurfaceProps {
  /** Starts the host PTY and returns its terminal id. Called once per mount. */
  open: (size: { cols: number; rows: number }) => Promise<string>;
  /** Called once `open` resolves with the host terminal id. */
  onOpen?: (hostId: string) => void;
  /** Called when the host reports `terminalExit` or the connection drops while running. */
  onExit?: (code: number | null | "disconnected", hostId: string) => void;
  /** Called if `open` rejects. */
  onError?: (error: unknown) => void;
  /** Formats the notice written into the terminal on exit or disconnect. */
  formatExit?: (code: number | null | "disconnected") => string;
  /** Formats the error written into the terminal if `open` rejects. */
  formatError?: (error: unknown) => string;
  /** Whether this terminal is currently visible/active (refits when becoming active). Default `true`. */
  active?: boolean;
  /** Focuses the terminal on mount and when becoming active. */
  autoFocus?: boolean;
  /** Optional predicate checked when becoming active; focuses only when it returns true. */
  shouldFocus?: () => boolean;
  /** Whether app-level chords (`appTakesKeyFromTerminal`) pass through to the window. Default `false`. */
  allowAppShortcuts?: boolean;
  /** Whether the host connection is currently open; dropping while running ends the terminal cleanly. */
  connected?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * Shared interactive xterm surface backed by a host PTY (`terminals.rs`). Used by both the shell `TerminalPane`
 * and `HarnessTerminalDialog` so shells, harness installers and sign-in prompts share the exact same terminal
 * implementation, theme, font, clipboard, link handling, resize sync and early-output buffering. On a touch screen
 * it carries a row of the keys a soft keyboard lacks (`TerminalKeys`).
 */
export function TerminalSurface({
  open,
  onOpen,
  onExit,
  onError,
  formatExit = defaultExitNotice,
  formatError = (error) => `\r\n[cannot open terminal: ${String(error)}]\r\n`,
  active = true,
  autoFocus = false,
  shouldFocus,
  allowAppShortcuts = false,
  connected = true,
  ariaLabel,
  className,
}: TerminalSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const hostIdRef = useRef<string | null>(null);
  const exitedRef = useRef(false);
  const unsubRef = useRef<(() => void) | null>(null);
  const touch = useMediaQuery("(pointer: coarse)");
  // Read by xterm's own listener as it types, and shown on the key.
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const holdCtrl = (held: boolean) => {
    ctrlRef.current = held;
    setCtrl(held);
  };

  const openRef = useRef(open);
  const onOpenRef = useRef(onOpen);
  const onExitRef = useRef(onExit);
  const onErrorRef = useRef(onError);
  const formatExitRef = useRef(formatExit);
  const formatErrorRef = useRef(formatError);
  const shouldFocusRef = useRef(shouldFocus);
  const allowAppShortcutsRef = useRef(allowAppShortcuts);
  const autoFocusRef = useRef(autoFocus);

  useEffect(() => {
    openRef.current = open;
    onOpenRef.current = onOpen;
    onExitRef.current = onExit;
    onErrorRef.current = onError;
    formatExitRef.current = formatExit;
    formatErrorRef.current = formatError;
    shouldFocusRef.current = shouldFocus;
    allowAppShortcutsRef.current = allowAppShortcuts;
    autoFocusRef.current = autoFocus;
  });

  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;

    const term = new Terminal({
      theme: cssTheme(),
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.25,
      letterSpacing: 0,
      cursorBlink: true,
      scrollback: 5000,
      macOptionIsMeta: true,
    });
    const addon = new FitAddon();
    term.loadAddon(addon);
    linkTerminal(term);
    term.open(element);
    fitQuietly(addon, element);
    if (autoFocusRef.current) term.focus();
    terminalRef.current = term;
    fitRef.current = addon;
    hostIdRef.current = null;
    exitedRef.current = false;

    let closed = false;
    const earlyOutput = new Map<string, string>();
    const earlyExit = new Map<string, number | null>();

    const handleExit = (code: number | null, id: string) => {
      if (exitedRef.current) return;
      exitedRef.current = true;
      api.forgetTerminal(id);
      unsubRef.current?.();
      unsubRef.current = null;
      term.write(formatExitRef.current(code));
      onExitRef.current?.(code, id);
    };

    // Subscribing before `open` buffers any output or fast exit that arrives before the RPC response returns.
    const unsub = subscribeHostEvents((method: string, params: unknown) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type === "terminal") {
        if (hostIdRef.current === null) {
          const prev = earlyOutput.get(event.id) ?? "";
          const combined = prev + event.data;
          earlyOutput.set(
            event.id,
            combined.length > MAX_PENDING ? combined.slice(combined.length - MAX_PENDING) : combined,
          );
          return;
        }
        if (event.id === hostIdRef.current) term.write(event.data);
      } else if (event.type === "terminalExit") {
        if (hostIdRef.current === null) {
          earlyExit.set(event.id, event.code);
          return;
        }
        if (event.id === hostIdRef.current) handleExit(event.code, event.id);
      }
    });
    unsubRef.current = unsub;

    const typed = term.onData((chunk) => {
      const id = hostIdRef.current;
      const input = ctrlRef.current ? withCtrl(chunk) : chunk;
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
      }
      if (id !== null && !exitedRef.current) {
        void api.terminalInput(id, input).catch(ignoreHostFailure);
      }
    });

    // Dragging a pane edge fits on every frame; debounce resize notifications so the PTY redraws once settled.
    let resizeTimer: number | undefined;
    const resized = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const id = hostIdRef.current;
        if (id !== null && !exitedRef.current) {
          void api.resizeTerminal(id, cols, rows).catch(ignoreHostFailure);
        }
      }, 100);
    });

    term.attachCustomKeyEventHandler((event) => {
      if (allowAppShortcutsRef.current && appTakesKeyFromTerminal(event)) return false;
      const clipboard = clipboardKey(event, term.hasSelection());
      // The copy event that follows reads the selection, so it is cleared only after it, ready for the next Ctrl+C
      // to interrupt again.
      if (clipboard === "copy" && event.type === "keydown") window.setTimeout(() => term.clearSelection());
      return clipboard === null;
    });

    const sizes = new ResizeObserver(() => fitQuietly(addon, element));
    sizes.observe(element);
    const stopTheme = observeTheme(() => {
      term.options.theme = cssTheme();
    });

    // Deferring the host RPC by one macrotask prevents React StrictMode's synchronous mount/unmount/remount
    // cycle in dev from spawning a duplicate PTY (which fails `harness.signIn`'s in-flight guard).
    const startTimer = window.setTimeout(() => {
      if (closed) return;
      fitQuietly(addon, element);
      const openedCols = term.cols || 80;
      const openedRows = term.rows || 24;
      void openRef
        .current({ cols: openedCols, rows: openedRows })
        .then((id) => {
          if (closed) {
            // The view went away while the host was starting the PTY: never leave it running.
            void api.closeTerminal(id).catch(ignoreHostFailure);
            return;
          }
          hostIdRef.current = id;
          // The container may have been fitted while the host was starting the process, at a size it never heard.
          if (openedCols !== term.cols || openedRows !== term.rows) {
            void api.resizeTerminal(id, term.cols, term.rows).catch(ignoreHostFailure);
          }
          onOpenRef.current?.(id);
          const queued = earlyOutput.get(id);
          if (queued !== undefined) term.write(queued);
          earlyOutput.clear();
          if (earlyExit.has(id)) {
            const code = earlyExit.get(id) ?? null;
            earlyExit.clear();
            handleExit(code, id);
          } else {
            earlyExit.clear();
          }
        })
        .catch((error: unknown) => {
          if (closed) return;
          exitedRef.current = true;
          unsubRef.current?.();
          unsubRef.current = null;
          earlyOutput.clear();
          earlyExit.clear();
          term.write(formatErrorRef.current(error));
          onErrorRef.current?.(error);
        });
    }, 0);

    return () => {
      closed = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(resizeTimer);
      sizes.disconnect();
      stopTheme();
      typed.dispose();
      resized.dispose();
      unsubRef.current?.();
      unsubRef.current = null;
      const id = hostIdRef.current;
      if (id !== null && !exitedRef.current) {
        void api.closeTerminal(id).catch(ignoreHostFailure);
      }
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      hostIdRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    if (fitRef.current !== null) fitQuietly(fitRef.current, containerRef.current);
    if (autoFocus || shouldFocusRef.current?.()) terminalRef.current?.focus();
  }, [active, autoFocus]);

  // The host closes a socket's PTYs when the socket drops, so reflect the disconnect in the terminal.
  useEffect(() => {
    if (connected) return;
    const id = hostIdRef.current;
    if (id === null || exitedRef.current) return;
    exitedRef.current = true;
    api.forgetTerminal(id);
    unsubRef.current?.();
    unsubRef.current = null;
    terminalRef.current?.write(formatExitRef.current("disconnected"));
    onExitRef.current?.("disconnected", id);
  }, [connected]);

  return (
    <div aria-hidden={!active} className={cn("flex flex-col overflow-hidden bg-card", !active && "invisible", className)}>
      <div ref={containerRef} aria-label={ariaLabel} className="min-h-0 flex-1 overflow-hidden px-2 py-1" />
      {touch ? (
        <TerminalKeys
          ctrl={ctrl}
          onCtrl={holdCtrl}
          onText={(text) => terminalRef.current?.input(text)}
          onCursor={(key) => {
            const term = terminalRef.current;
            term?.input(`\u001b${term.modes.applicationCursorKeysMode ? "O" : "["}${key}`);
          }}
        />
      ) : null}
    </div>
  );
}
