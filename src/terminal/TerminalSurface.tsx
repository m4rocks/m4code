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
import { RpcError } from "@/runtime/rpc";
import { findLiveRelay, useAppStore } from "@/runtime/store";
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
function fitQuietly(addon: FitAddon, element: HTMLElement | null): boolean {
  if (element === null || element.clientWidth === 0 || element.clientHeight === 0) return false;
  try {
    // With no cell size yet xterm cannot propose columns or rows; report failure so the same size is retried.
    if (addon.proposeDimensions() === undefined) return false;
    addon.fit();
    return true;
  } catch {
    // The next ResizeObserver tick fits it once the container has been measured.
    return false;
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
  /**
   * The desktop host this terminal's PTY runs on, when known. One advertising `terminal-reattach-v1` keeps the
   * PTY and its scrollback across reconnects: the surface reattaches instead of ending, and unmounting only
   * detaches. Without it (or on an older host) the existing behaviour holds: a drop ends the terminal.
   */
  ownerHostId?: string | null;
  /**
   * Read on unmount: whether this surface's tab was explicitly closed or its shell replaced. A closed tab kills
   * its PTY (`closeTerminal`); any other unmount on a reattach host only detaches it (`detachTerminal`).
   */
  isClosing?: () => boolean;
  /**
   * The tab was restored from what a previous window stored, so its shell may already run on the host with
   * scrollback: attach from seq zero and let the replay draw it, instead of writing early output past it and
   * asking only for what follows. Needs a reattach host; ignored otherwise.
   */
  recoverFromStart?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * Shared interactive xterm surface backed by a host PTY (`host/terminals/terminals.ts`). Used by both the shell `TerminalPane`
 * and `HarnessTerminalDialog` so shells, harness installers and sign-in prompts share the exact same terminal
 * implementation, theme, font, clipboard, link handling, resize sync and early-output buffering. On a touch screen
 * it carries a row of the keys a soft keyboard lacks (`TerminalKeys`).
 *
 * When the terminal's host advertises `terminal-reattach-v1` (`ownerHostId`), a dropped socket no longer ends the
 * terminal: the xterm and its scrollback stay up behind a "Reconnecting…" pill, keystrokes typed while down are
 * dropped, and the surface reattaches with `terminal.attach` when the socket returns, resetting the scrollback
 * first if the host truncated the replay.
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
  ownerHostId = null,
  isClosing,
  recoverFromStart = false,
  ariaLabel,
  className,
}: TerminalSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  /** Mirrors `active` for the mount-once effects below, which must not fit or blink a hidden terminal. */
  const activeRef = useRef(active);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** The mount effect's size-deduping fit, shared so refitting on becoming active also records the size it fitted. */
  const fitNowRef = useRef<(() => void) | null>(null);
  /** Ends the terminal that is running, if one is: the process exited, or its connection went. */
  const endRef = useRef<((code: number | null | "disconnected") => void) | null>(null);
  /** Reattaches the running terminal after its socket came back, if the host keeps PTYs across sockets. */
  const reattachRef = useRef<(() => void) | null>(null);
  /**
   * Records a disconnect that arrived while the `open` RPC was still in flight, which `end` could not act on
   * yet (the terminal had no host id): the open handler reads it when the open answers.
   */
  const disconnectRef = useRef<(() => void) | null>(null);
  /** Whether the host keeps this terminal's PTY across reconnects (`terminal-reattach-v1`). */
  const reattach = useAppStore((state) => {
    if (ownerHostId === null) return false;
    if (state.environments[ownerHostId]?.welcome?.host.capabilities.includes("terminal-reattach-v1") ?? false) {
      return true;
    }
    // A host reached only through a live relay has no welcome here: its capabilities ride in the relay's
    // peer list, so a relayed terminal reattaches when that peer advertises support.
    return findLiveRelay(ownerHostId, state.environments)?.peer.liveCapabilities?.includes("terminal-reattach-v1") ?? false;
  });
  const touch = useMediaQuery("(pointer: coarse)");
  // Read by xterm's own listener as it types, and shown on the key.
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const holdCtrl = (held: boolean) => {
    ctrlRef.current = held;
    setCtrl(held);
  };

  // Read when the terminal needs them, so a caller's new functions never start it over.
  const props = {
    open,
    onOpen,
    onExit,
    onError,
    formatExit,
    formatError,
    shouldFocus,
    allowAppShortcuts,
    autoFocus,
    connected,
    reattach,
    ownerHostId,
    isClosing,
    recoverFromStart,
  };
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
      cursorBlink: activeRef.current,
      scrollback: 5000,
      macOptionIsMeta: true,
    });
    const addon = new FitAddon();
    /**
     * The content-box size the last successful fit used, so a same-size resize tick does not fit (and reflow)
     * again. Content-box, to match what a `ResizeObserver` entry reports: the container's padding is excluded.
     */
    const inset = getComputedStyle(element);
    const paddingX = (parseFloat(inset.paddingLeft) || 0) + (parseFloat(inset.paddingRight) || 0);
    const paddingY = (parseFloat(inset.paddingTop) || 0) + (parseFloat(inset.paddingBottom) || 0);
    let lastFitWidth = 0;
    let lastFitHeight = 0;
    const fitNow = () => {
      const width = element.clientWidth - paddingX;
      const height = element.clientHeight - paddingY;
      if (width <= 0 || height <= 0 || (width === lastFitWidth && height === lastFitHeight)) return;
      if (fitQuietly(addon, element)) {
        lastFitWidth = width;
        lastFitHeight = height;
      }
    };
    fitNowRef.current = fitNow;
    term.loadAddon(addon);
    linkTerminal(term);
    term.open(element);
    fitNow();
    if (latest.current.autoFocus) term.focus();
    terminalRef.current = term;
    fitRef.current = addon;

    let closed = false;
    /** The host's terminal, once `open` has answered. */
    let hostId: string | null = null;
    let exited = false;
    /**
     * A disconnect that arrived while `open` was still in flight: `end` could not act on it (no host id yet),
     * so the open handler ends the terminal the moment the open answers, instead of binding to a dead PTY.
     */
    let pendingDisconnect = false;
    /** The last output seq written to the xterm: duplicates (a replayed chunk, say) are dropped, not drawn twice. */
    let lastSeq = 0;
    /** While an attach is in flight, output waits here: a truncated replay must reset the scrollback first. */
    let attaching = false;
    const pending: { seq: number; data: string }[] = [];
    let pendingExit: { code: number | null } | null = null;
    const earlyOutput = new Map<string, { data: string; seq: number }>();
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

    /** Notes a drop that `end` could not act on yet because the open RPC is still in flight. */
    disconnectRef.current = () => {
      if (hostId === null && !exited) pendingDisconnect = true;
    };

    /** The host no longer holds this terminal (it restarted, or the detached TTL expired): end it with a notice. */
    const lost = (id: string) => {
      if (exited) return;
      exited = true;
      api.forgetTerminal(id);
      unsubscribe();
      term.write("\r\n[this terminal is gone from the host — it may have restarted or expired]\r\n");
      latest.current.onExit?.("disconnected", id);
    };

    /** Writes what buffered during an attach, in seq order, skipping anything already on screen. */
    const flushPending = () => {
      for (const chunk of pending.splice(0).sort((a, b) => a.seq - b.seq)) {
        if (chunk.seq <= lastSeq) continue;
        lastSeq = chunk.seq;
        term.write(chunk.data);
      }
    };

    /**
     * Pulls the output missed while the socket was down, then resumes live. Replay events arrive before the
     * attach answers, so they buffer until it does: only then is it known whether the scrollback must reset.
     */
    const reattachNow = () => {
      const id = hostId;
      if (id === null || exited || closed || attaching || !latest.current.reattach) return;
      attaching = true;
      pendingExit = null;
      api
        .attachTerminal(id, lastSeq)
        .then((result) => {
          attaching = false;
          if (closed || exited) return;
          if (result.truncated) {
            // The host dropped the oldest output, so the scrollback has a hole: start it over from the replay.
            term.reset();
            lastSeq = result.fromSeq - 1;
          }
          flushPending();
          lastSeq = Math.max(lastSeq, result.seq);
          // The pane may have been resized while the socket was down.
          if (result.cols !== term.cols || result.rows !== term.rows) {
            void api.resizeTerminal(id, term.cols, term.rows).catch(ignoreHostFailure);
          }
          let code: number | null | undefined;
          if (pendingExit !== null) code = pendingExit.code;
          else if (result.exited) code = result.code ?? null;
          pendingExit = null;
          if (code !== undefined) end(code);
        })
        .catch((error: unknown) => {
          attaching = false;
          if (closed) return;
          if (error instanceof RpcError && error.code === "not_found") {
            pending.length = 0;
            pendingExit = null;
            lost(id);
            return;
          }
          // The socket dropped again mid-attach: what arrived is still valid output, and the next reconnect
          // retries the attach with the seq this surface has now reached.
          flushPending();
          const code = pendingExit?.code;
          pendingExit = null;
          if (code !== undefined && !exited) end(code);
        });
    };
    reattachRef.current = reattachNow;

    // Subscribing before `open` buffers any output or fast exit that arrives before the RPC response returns.
    const unsubscribe = subscribeHostEvents((method: string, params: unknown) => {
      if (method === "mesh.resync") {
        // The relay remade its link to this terminal's host after a gap: reattach now to recover the missed
        // scrollback instead of waiting for the next reconnect.
        if ((params as { hostId?: unknown }).hostId === latest.current.ownerHostId) reattachNow();
        return;
      }
      if (method !== "event") return;
      const event = params as Event;
      if (event.type === "terminal") {
        if (hostId === null) {
          const prev = earlyOutput.get(event.id) ?? { data: "", seq: 0 };
          const combined = prev.data + event.data;
          earlyOutput.set(event.id, {
            data: combined.length > MAX_PENDING ? combined.slice(combined.length - MAX_PENDING) : combined,
            seq: Math.max(prev.seq, event.seq ?? 0),
          });
          return;
        }
        if (event.id !== hostId) return;
        if (event.seq !== undefined && event.seq <= lastSeq) return;
        if (attaching) {
          if (event.seq !== undefined) pending.push({ seq: event.seq, data: event.data });
          else term.write(event.data);
          return;
        }
        if (event.seq !== undefined) lastSeq = event.seq;
        term.write(event.data);
      } else if (event.type === "terminalExit") {
        if (hostId === null) {
          earlyExit.set(event.id, event.code);
          return;
        }
        if (event.id !== hostId) return;
        if (attaching) {
          pendingExit = { code: event.code };
          return;
        }
        end(event.code);
      }
    });

    const typed = term.onData((chunk) => {
      // Keys typed while the socket is down are dropped, never buffered and blasted into a prompt minutes later.
      if (latest.current.reattach && !latest.current.connected) return;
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

    // Dragging a pane edge reports every frame: coalesce those fits into one per frame, skip a size already
    // fitted, and leave a hidden terminal alone (becoming active refits it below). The latest size wins.
    let fitFrame = 0;
    let pendingFit: { width: number; height: number } | null = null;
    const sizes = new ResizeObserver((entries) => {
      if (!activeRef.current) return;
      const rect = entries[0]?.contentRect;
      if (rect === undefined) return;
      if (rect.width === lastFitWidth && rect.height === lastFitHeight) return;
      pendingFit = { width: rect.width, height: rect.height };
      if (fitFrame !== 0) return;
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = 0;
        const next = pendingFit;
        pendingFit = null;
        if (next === null || closed || !activeRef.current) return;
        if (next.width === lastFitWidth && next.height === lastFitHeight) return;
        fitNow();
      });
    });
    sizes.observe(element);
    const stopTheme = subscribeTheme(() => {
      term.options.theme = cssTheme();
    });

    // Deferring the host RPC by one macrotask prevents React StrictMode's synchronous mount/unmount/remount
    // cycle in dev from spawning a duplicate PTY (which fails `harness.signIn`'s in-flight guard).
    const startTimer = window.setTimeout(() => {
      if (closed) return;
      fitNow();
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
          // A recovered tab takes over a shell that already has scrollback: attach from zero and let the replay
          // draw it, instead of writing early output past it and asking only for what follows. Everything the
          // shell wrote meanwhile is in its ring, so the replay carries it exactly once. lastSeq is still zero
          // here, so the attach below asks from the start.
          const recover = latest.current.recoverFromStart && latest.current.reattach;
          const queued = earlyOutput.get(id);
          if (!recover && queued !== undefined) {
            term.write(queued.data);
            lastSeq = Math.max(lastSeq, queued.seq);
          }
          earlyOutput.clear();
          const code = earlyExit.get(id);
          earlyExit.clear();
          if (code !== undefined) end(code);
          // A drop that arrived while this open was in flight could not end the terminal yet (it had no host
          // id). On a host that keeps no PTY across sockets the shell this open spawned died with that socket,
          // so end now rather than leave the surface bound to a dead PTY; on a reattach host the reattachNow
          // below pulls whatever the shell drew meanwhile.
          else if (pendingDisconnect && !latest.current.reattach) end("disconnected");
          pendingDisconnect = false;
          // On a reattach host, pull whatever the PTY drew before this surface was listening: a retried open
          // can take over a shell that has already produced output.
          reattachNow();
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
      if (fitFrame !== 0) window.cancelAnimationFrame(fitFrame);
      sizes.disconnect();
      stopTheme();
      typed.dispose();
      resized.dispose();
      unsubscribe();
      reattachRef.current = null;
      disconnectRef.current = null;
      if (hostId !== null && !exited) {
        if (latest.current.reattach) {
          // An explicitly closed or replaced tab kills its PTY; any other unmount only detaches it, so the
          // shell and its scrollback survive for a reattach.
          if (latest.current.isClosing?.() === true) void api.closeTerminal(hostId).catch(ignoreHostFailure);
          else void api.detachTerminal(hostId).catch(ignoreHostFailure);
        } else {
          void api.closeTerminal(hostId).catch(ignoreHostFailure);
        }
      }
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      fitNowRef.current = null;
      endRef.current = null;
    };
  }, []);

  useEffect(() => {
    activeRef.current = active;
    // A hidden terminal keeps no blink timer alive; showing it again resumes the blink (and refits below).
    if (terminalRef.current !== null) terminalRef.current.options.cursorBlink = active;
    if (!active) return;
    if (fitNowRef.current !== null) fitNowRef.current();
    else if (fitRef.current !== null) fitQuietly(fitRef.current, containerRef.current);
    if (autoFocus || latest.current.shouldFocus?.()) terminalRef.current?.focus();
  }, [active, autoFocus]);

  // The host closes a socket's PTYs when the socket drops, so reflect the disconnect in the terminal — unless
  // the host keeps them (`terminal-reattach-v1`): then the surface stays alive and reattaches when the socket
  // returns, having dropped any keys typed while it was down.
  const wasConnected = useRef(connected);
  useEffect(() => {
    const was = wasConnected.current;
    wasConnected.current = connected;
    if (!reattach) {
      if (!connected) {
        // A drop while the open RPC is still in flight cannot end the terminal yet (it has no host id):
        // remember it so the open handler ends the surface the moment the open answers.
        disconnectRef.current?.();
        endRef.current?.("disconnected");
      }
      return;
    }
    if (connected && !was) reattachRef.current?.();
  }, [connected, reattach]);

  return (
    <div aria-hidden={!active} className={cn("flex flex-col overflow-hidden bg-card", !active && "invisible", className)}>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div ref={containerRef} aria-label={ariaLabel} className="min-h-0 flex-1 overflow-hidden px-2 py-1" />
        {reattach && !connected ? (
          <div className="pointer-events-none absolute inset-x-0 top-1 flex justify-center">
            <span className="rounded-full border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground shadow-sm">
              Reconnecting…
            </span>
          </div>
        ) : null}
      </div>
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
