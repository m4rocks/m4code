import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";

import { useMediaQuery } from "@/hooks/useMediaQuery";
import { subscribeTheme } from "@/hooks/useThemeMode";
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

/** Default notice written into the terminal when the host process exits or the connection drops. */
function defaultExitNotice(code: number | null | "disconnected"): string {
  const reason =
    code === "disconnected"
      ? "the connection to the host dropped, which closed this terminal"
      : code === null
        ? "the process ended"
        : `exited with code ${code}`;
  return `\r\n[${reason}]\r\n`;
}

interface TerminalSurfaceProps {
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
 * Shared interactive xterm surface backed by a host PTY (`host/terminals/terminals.ts`). Used by both the shell `TerminalPane`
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
  /** Ends the terminal that is running, if one is: the process exited, or its connection went. */
  const endRef = useRef<((code: number | null | "disconnected") => void) | null>(null);
  const touch = useMediaQuery("(pointer: coarse)");
  // Read by xterm's own listener as it types, and shown on the key.
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const holdCtrl = (held: boolean) => {
    ctrlRef.current = held;
    setCtrl(held);
  };

  // Read when the terminal needs them, so a caller's new functions never start it over.
  const props = { open, onOpen, onExit, onError, formatExit, formatError, shouldFocus, allowAppShortcuts, autoFocus };
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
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
    if (latest.current.autoFocus) term.focus();
    terminalRef.current = term;
    fitRef.current = addon;

    let closed = false;
    /** The host's terminal, once `open` has answered. */
    let hostId: string | null = null;
    let exited = false;
    const earlyOutput = new Map<string, string>();
    const earlyExit = new Map<string, number | null>();

    const end = (code: number | null | "disconnected") => {
      if (exited || hostId === null) return;
      exited = true;
      api.forgetTerminal(hostId);
      unsubscribe();
      term.write(latest.current.formatExit(code));
      latest.current.onExit?.(code, hostId);
    };
    endRef.current = end;

    // Subscribing before `open` buffers any output or fast exit that arrives before the RPC response returns.
    const unsubscribe = subscribeHostEvents((method: string, params: unknown) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type === "terminal") {
        if (hostId === null) {
          const prev = earlyOutput.get(event.id) ?? "";
          const combined = prev + event.data;
          earlyOutput.set(
            event.id,
            combined.length > MAX_PENDING ? combined.slice(combined.length - MAX_PENDING) : combined,
          );
          return;
        }
        if (event.id === hostId) term.write(event.data);
      } else if (event.type === "terminalExit") {
        if (hostId === null) {
          earlyExit.set(event.id, event.code);
          return;
        }
        if (event.id === hostId) end(event.code);
      }
    });

    const typed = term.onData((chunk) => {
      const input = ctrlRef.current ? withCtrl(chunk) : chunk;
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
      }
      if (hostId !== null && !exited) void api.terminalInput(hostId, input).catch(ignoreHostFailure);
    });

    // Dragging a pane edge fits on every frame; debounce resize notifications so the PTY redraws once settled.
    let resizeTimer: number | undefined;
    const resized = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (hostId !== null && !exited) void api.resizeTerminal(hostId, cols, rows).catch(ignoreHostFailure);
      }, 100);
    });

    term.attachCustomKeyEventHandler((event) => {
      if (latest.current.allowAppShortcuts && appTakesKeyFromTerminal(event)) return false;
      const clipboard = clipboardKey(event, term.hasSelection());
      // The copy event that follows reads the selection, so it is cleared only after it, ready for the next Ctrl+C
      // to interrupt again.
      if (clipboard === "copy" && event.type === "keydown") window.setTimeout(() => term.clearSelection());
      return clipboard === null;
    });

    const sizes = new ResizeObserver(() => fitQuietly(addon, element));
    sizes.observe(element);
    const stopTheme = subscribeTheme(() => {
      term.options.theme = cssTheme();
    });

    // Deferring the host RPC by one macrotask prevents React StrictMode's synchronous mount/unmount/remount
    // cycle in dev from spawning a duplicate PTY (which fails `harness.signIn`'s in-flight guard).
    const startTimer = window.setTimeout(() => {
      if (closed) return;
      fitQuietly(addon, element);
      const openedCols = term.cols || 80;
      const openedRows = term.rows || 24;
      void latest.current
        .open({ cols: openedCols, rows: openedRows })
        .then((id) => {
          if (closed) {
            // The view went away while the host was starting the PTY: never leave it running.
            void api.closeTerminal(id).catch(ignoreHostFailure);
            return;
          }
          hostId = id;
          // The container may have been fitted while the host was starting the process, at a size it never heard.
          if (openedCols !== term.cols || openedRows !== term.rows) {
            void api.resizeTerminal(id, term.cols, term.rows).catch(ignoreHostFailure);
          }
          latest.current.onOpen?.(id);
          const queued = earlyOutput.get(id);
          if (queued !== undefined) term.write(queued);
          earlyOutput.clear();
          const code = earlyExit.get(id);
          earlyExit.clear();
          if (code !== undefined) end(code);
        })
        .catch((error: unknown) => {
          if (closed) return;
          exited = true;
          unsubscribe();
          earlyOutput.clear();
          earlyExit.clear();
          term.write(latest.current.formatError(error));
          latest.current.onError?.(error);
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
      unsubscribe();
      if (hostId !== null && !exited) void api.closeTerminal(hostId).catch(ignoreHostFailure);
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      endRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    if (fitRef.current !== null) fitQuietly(fitRef.current, containerRef.current);
    if (autoFocus || latest.current.shouldFocus?.()) terminalRef.current?.focus();
  }, [active, autoFocus]);

  // The host closes a socket's PTYs when the socket drops, so reflect the disconnect in the terminal.
  useEffect(() => {
    if (!connected) endRef.current?.("disconnected");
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
