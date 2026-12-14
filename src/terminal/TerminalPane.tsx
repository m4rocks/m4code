import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Plus, X } from "lucide-react";
import { useEffect, useRef } from "react";

import type { Event } from "@/protocol/Event";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { subscribeHostEvents } from "@/runtime/boot";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { appTakesKeyFromTerminal, isMac, keyOfCode } from "@/shell/commands/keybindings";
import { Button } from "@/ui/button";
import { cn } from "@/lib/utils";

import { forgetTerminal, noteOpen, receiveExit, receiveOutput, registerSink } from "./sessions.logic";
import {
  allTabs,
  HOME_SCOPE,
  preferredCwd,
  scopeIn,
  useCurrentScope,
  useTerminalOpen,
  useTerminals,
  type TerminalTab,
} from "./tabs.logic";
import { linkTerminal } from "./links";
import { TERMINAL_FONT_FAMILY, terminalFontReady, xtermTheme } from "./theme.logic";

// The pane loads with its first terminal, so it holds that terminal back until its face is in (`terminalFontReady`).
await terminalFontReady(13);

/**
 * The terminal pane: one xterm per tab, each backed by a shell process on the host, and each session with tabs of
 * its own (`tabs.logic`).
 *
 * Output reaches a tab through `sessions.logic`, because the host addresses it by terminal id. The pane keeps
 * its subscriptions on the runtime's event stream: the terminal events are not workspace state, so the store
 * deliberately ignores them.
 *
 * A shell lives exactly as long as its tab: hiding the pane in `PaneLayout` collapses the panel and leaves the
 * xterms, and the processes behind them, alone. Only the tab's close button, or the shell exiting, ends one.
 */

function ignoreHostFailure(): void {
  // A shell that has already exited cannot take input; a closed tab cannot be resized. Neither is worth a dialog.
}

function cssTheme() {
  const style = getComputedStyle(document.documentElement);
  return xtermTheme((name) => style.getPropertyValue(name));
}

/**
 * Fits the terminal to its container, unless the container has no size: a collapsed pane would fit to a couple of
 * columns and make the shell reflow everything it has drawn into them.
 */
function fitQuietly(addon: FitAddon, element: HTMLElement | null): void {
  if (element === null || element.clientWidth === 0 || element.clientHeight === 0) return;
  try {
    addon.fit();
  } catch {
    // The next ResizeObserver tick fits it once the pane has been measured.
  }
}

/**
 * Whether a keystroke is the clipboard's rather than the shell's, outside macOS where Command already copies and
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

function TerminalView({ tab, scope, active }: { tab: TerminalTab; scope: string; active: boolean }) {
  const container = useRef<HTMLDivElement | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const { key, cwd } = tab;

  // One host shell per tab, opened when the tab's xterm appears and closed when the tab itself goes away.
  useEffect(() => {
    const element = container.current;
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
    terminal.current = term;
    fit.current = addon;

    let hostId: string | null = null;
    let detach: (() => void) | null = null;
    let closed = false;

    const typed = term.onData((chunk) => {
      if (hostId !== null) void api.terminalInput(hostId, chunk).catch(ignoreHostFailure);
    });
    // Dragging the pane's edge fits it on every frame; the shell redraws its prompt on each resize it is told about,
    // so it hears only the size the drag settles on.
    let resizeTimer: number | undefined;
    const resized = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (hostId !== null) void api.resizeTerminal(hostId, cols, rows).catch(ignoreHostFailure);
      }, 100);
    });
    // Only the app's own chords and the clipboard's leave the terminal: every other Ctrl key is one bash and readline
    // use.
    term.attachCustomKeyEventHandler((event) => {
      if (appTakesKeyFromTerminal(event)) return false;
      const clipboard = clipboardKey(event, term.hasSelection());
      // The copy event that follows reads the selection, so it is cleared only after it, ready for the next Ctrl+C
      // to interrupt again.
      if (clipboard === "copy" && event.type === "keydown") window.setTimeout(() => term.clearSelection());
      return clipboard === null;
    });

    const sizes = new ResizeObserver(() => fitQuietly(addon, element));
    sizes.observe(element);
    const theme = observeTheme(() => {
      term.options.theme = cssTheme();
    });

    // The shell runs on the host of the session it belongs to, which need not be the one on screen: a session in
    // the background that moves into a worktree opens its shell again there.
    const owner = scope === HOME_SCOPE ? null : (useAppStore.getState().threadHosts[scope] ?? null);
    const openedCols = term.cols;
    const openedRows = term.rows;
    api
      .openTerminal(cwd, openedCols, openedRows, owner)
      .then((opened) => {
        if (closed) {
          // The pane went away while the host was starting the shell: it must not be left running.
          void api.closeTerminal(opened.id).catch(ignoreHostFailure);
          return;
        }
        hostId = opened.id;
        // The pane may have been fitted while the host was starting the shell, at a size the shell never heard.
        if (openedCols !== term.cols || openedRows !== term.rows) {
          void api.resizeTerminal(opened.id, term.cols, term.rows).catch(ignoreHostFailure);
        }
        // From here on the host may stream this shell; anything already sent waits for the sink below.
        noteOpen(opened.id);
        useTerminals.getState().attach(key, opened.id);
        detach = registerSink(opened.id, { write: (output) => term.write(output) });
      })
      .catch((error: unknown) => {
        if (!closed) term.write(`\r\n[cannot open a shell here: ${String(error)}]\r\n`);
      });

    return () => {
      closed = true;
      window.clearTimeout(resizeTimer);
      sizes.disconnect();
      theme();
      typed.dispose();
      resized.dispose();
      detach?.();
      if (hostId !== null) {
        forgetTerminal(hostId);
        void api.closeTerminal(hostId).catch(ignoreHostFailure);
      }
      term.dispose();
      terminal.current = null;
      fit.current = null;
    };
  }, [key, cwd, scope]);

  useEffect(() => {
    if (!active) return;
    if (fit.current !== null) fitQuietly(fit.current, container.current);
    // Only when the user asked for this shell: opening the pane, picking or adding the tab. Switching to a session
    // whose terminal is open leaves the keyboard where it was.
    if (useTerminals.getState().takeFocus(key)) terminal.current?.focus();
  }, [active, key]);

  return (
    <div
      ref={container}
      aria-hidden={!active}
      className={cn("absolute inset-0 overflow-hidden px-2 py-1", !active && "invisible")}
    />
  );
}

function TabButton({ tab, active }: { tab: TerminalTab; active: boolean }) {
  const exited = tab.ended;
  return (
    <div
      className={cn(
        "group flex h-6 max-w-48 min-w-0 items-center gap-1 rounded-md pr-0.5 pl-2 text-xs",
        active ? "bg-row-active text-foreground" : "text-muted-foreground hover:bg-row-hover",
      )}
    >
      <button
        type="button"
        role="tab"
        data-touch="off"
        aria-selected={active}
        aria-label={tab.title}
        title={exited ? `${tab.cwd} (exited)` : tab.cwd}
        className="min-w-0 flex-1 cursor-pointer truncate text-left outline-none"
        onClick={() => useTerminals.getState().activate(tab.key)}
        onAuxClick={() => useTerminals.getState().close(tab.key)}
      >
        <span className={cn("truncate", exited && "text-subtle-foreground")}>{tab.title}</span>
      </button>
      <Button
        size="icon-xs"
        variant="ghost"
        data-touch="off"
        aria-label={`Close ${tab.title}`}
        className="size-4 opacity-60 group-hover:opacity-100"
        onClick={() => useTerminals.getState().close(tab.key)}
      >
        <X />
      </Button>
    </div>
  );
}

export function TerminalPane() {
  const platform = usePlatform();
  const scope = useCurrentScope();
  const scopes = useTerminals((state) => state.scopes);
  const { tabs, activeKey } = scopeIn({ scopes }, scope);
  const threadId = useSelection((state) => state.threadId);
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const home = useAppStore((state) => state.welcome?.home ?? null);
  const paneOpen = useTerminalOpen();

  const cwd = preferredCwd({
    threadCwd: threadId === null ? null : (threads[threadId]?.cwd ?? null),
    projects,
    home,
  });

  // A session that moves into a worktree, or back, takes its shells with it.
  useEffect(() => {
    useTerminals.getState().follow(Object.fromEntries(Object.values(threads).map((thread) => [thread.id, thread.cwd])));
  }, [threads]);

  // A session's first shell opens when its pane is first shown, in the session's folder; the runtime answers
  // `host.hello` first. The pane stays mounted while hidden, so it must not start a shell nobody asked for.
  useEffect(() => {
    if (!paneOpen || cwd === null) return;
    if (scopeIn(useTerminals.getState(), scope).tabs.length > 0) return;
    useTerminals.getState().add(scope, cwd);
  }, [cwd, paneOpen, scope]);

  useEffect(() => {
    if (platform === null) return;
    const handle = (method: string, params: unknown) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type === "terminal") receiveOutput(event.id, event.data);
      else if (event.type === "terminalExit") {
        receiveExit(event.id, event.code);
        useTerminals.getState().exit(event.id, event.code);
      }
    };
    // The pool carries every mounted host, the local one included; listening to a connection directly as well
    // would write each chunk of output twice.
    return subscribeHostEvents(handle);
  }, [platform]);

  // The host closes a socket's shells when the socket goes, so a dropped connection ends every shell, in every session.
  const status = useAppStore((state) => state.status);
  useEffect(() => {
    if (status === "open") return;
    for (const tab of allTabs(useTerminals.getState())) {
      if (tab.hostId === null || tab.ended) continue;
      receiveExit(tab.hostId, "disconnected");
      useTerminals.getState().exit(tab.hostId, null);
    }
  }, [status]);

  const openTab = () => {
    if (cwd === null) return;
    useTerminals.getState().add(scope, cwd);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-1.5">
        <div
          role="tablist"
          aria-label="Terminals"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {tabs.map((tab) => (
            <TabButton key={tab.key} tab={tab} active={tab.key === activeKey} />
          ))}
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          data-touch="off"
          className="shrink-0"
          aria-label="New terminal"
          title={cwd === null ? "No folder to open a shell in yet" : `New shell in ${cwd}`}
          disabled={cwd === null}
          onClick={openTab}
        >
          <Plus />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {tabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <p>No shell is open.</p>
            <Button size="sm" variant="secondary" disabled={cwd === null} onClick={openTab}>
              Open a terminal
            </Button>
          </div>
        ) : null}
        {/* Every session's shells stay mounted, so switching back finds them as they were; only the session on
            screen shows its own. Showing the pane counts as activating its tab, so opening it puts the caret in the
            shell. */}
        {Object.entries(scopes).flatMap(([id, held]) =>
          held.tabs.map((tab) => (
            <TerminalView
              key={tab.key}
              tab={tab}
              scope={id}
              active={paneOpen && id === scope && tab.key === held.activeKey}
            />
          )),
        )}
      </div>
    </div>
  );
}
