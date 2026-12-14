import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { CheckCircle2, CircleAlert, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { messageOf } from "@/lib/errors";
import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import { api } from "@/runtime/api";
import { subscribeHostEvents } from "@/runtime/boot";
import { useAppStore } from "@/runtime/store";
import { installHarness, signInHarness } from "@/settings/harness/harnessApi";
import { isMac, keyOfCode } from "@/shell/commands/keybindings";
import { MAX_PENDING } from "@/terminal/sessions.logic";
import { linkTerminal } from "@/terminal/links";
import { TERMINAL_FONT_FAMILY, terminalFontReady, xtermTheme } from "@/terminal/theme.logic";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Spinner } from "@/ui/spinner";

// Loaded only when a terminal opens, so it holds that terminal back until its face is in (`terminalFontReady`).
await terminalFontReady(13);

export type HarnessTerminalKind = "install" | "signIn" | "switchAccount";

export interface HarnessTerminalAction {
  harness: Harness;
  name: string;
  kind: HarnessTerminalKind;
}

function titleOf(action: HarnessTerminalAction): string {
  switch (action.kind) {
    case "install":
      return `Install ${action.name}`;
    case "signIn":
      return `Sign in to ${action.name}`;
    case "switchAccount":
      return `Switch ${action.name} account`;
  }
}

function descriptionOf(action: HarnessTerminalAction): string {
  switch (action.kind) {
    case "install":
      return "Installing globally on this machine. Output streams live below.";
    case "signIn":
      return "Complete authentication in the browser or follow the prompts below.";
    case "switchAccount":
      return action.harness === "opencode"
        ? "Add or update provider credentials in OpenCode below."
        : "Signing out of the current account and starting a fresh sign-in.";
  }
}

function clipboardKey(event: KeyboardEvent, hasSelection: boolean): "copy" | "paste" | null {
  if (isMac() || !event.ctrlKey || event.altKey || event.metaKey) return null;
  const key = event.shiftKey ? (keyOfCode(event.code) ?? event.key.toLowerCase()) : event.key.toLowerCase();
  if (key === "v") return "paste";
  if (key === "c" && !event.shiftKey && hasSelection) return "copy";
  return null;
}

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

function cssTheme() {
  const style = getComputedStyle(document.documentElement);
  return xtermTheme((name) => style.getPropertyValue(name));
}

function fitQuietly(addon: FitAddon, element: HTMLElement | null): void {
  if (element === null || element.clientWidth === 0 || element.clientHeight === 0) return;
  try {
    addon.fit();
  } catch {
    // Next ResizeObserver tick fits once measured.
  }
}

type RunState =
  | { phase: "starting" }
  | { phase: "running"; command: string }
  | { phase: "exited"; command: string; code: number | null }
  | { phase: "error"; message: string };

function HarnessTerminalSession({
  action,
  hostId,
  onFinished,
  onBusyChange,
  onRetry,
  onClose,
}: {
  action: HarnessTerminalAction;
  hostId?: string | null;
  onFinished: () => void;
  onBusyChange: (busy: boolean) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const finishedRef = useRef(onFinished);
  useEffect(() => {
    finishedRef.current = onFinished;
  }, [onFinished]);
  const [state, setState] = useState<RunState>({ phase: "starting" });
  const connectionStatus = useAppStore((s) => s.status);
  const busy = state.phase === "starting" || state.phase === "running";

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  const disconnected = busy && connectionStatus !== "open";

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
    term.focus();

    let terminalId: string | null = null;
    let exited = false;
    let cancelled = false;
    let commandText = "";
    const earlyOutput = new Map<string, string>();
    const earlyExit = new Map<string, number | null>();

    const handleExit = (code: number | null) => {
      exited = true;
      const notice =
        code === 0
          ? "\r\n[completed]\r\n"
          : code === null
            ? "\r\n[process ended]\r\n"
            : `\r\n[exited with code ${code}]\r\n`;
      term.write(notice);
      setState({ phase: "exited", command: commandText, code });
      finishedRef.current();
    };

    const unsub = subscribeHostEvents((method: string, params: unknown) => {
      if (method !== "event") return;
      const event = params as Event;
      if (event.type === "terminal") {
        if (terminalId === null) {
          const prev = earlyOutput.get(event.id) ?? "";
          const combined = prev + event.data;
          earlyOutput.set(
            event.id,
            combined.length > MAX_PENDING ? combined.slice(combined.length - MAX_PENDING) : combined,
          );
          return;
        }
        if (event.id === terminalId) {
          term.write(event.data);
        }
      } else if (event.type === "terminalExit") {
        if (terminalId === null) {
          earlyExit.set(event.id, event.code);
          return;
        }
        if (event.id === terminalId) {
          handleExit(event.code);
        }
      }
    });

    const typed = term.onData((chunk) => {
      if (terminalId !== null && !exited) {
        void api.terminalInput(terminalId, chunk).catch(() => {});
      }
    });

    term.attachCustomKeyEventHandler((event) => {
      const clipboard = clipboardKey(event, term.hasSelection());
      if (clipboard === "copy" && event.type === "keydown") window.setTimeout(() => term.clearSelection());
      return clipboard === null;
    });

    let resizeTimer: number | undefined;
    const resized = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (terminalId !== null && !exited) {
          void api.resizeTerminal(terminalId, cols, rows).catch(() => {});
        }
      }, 100);
    });

    const observer = new ResizeObserver(() => fitQuietly(addon, element));
    observer.observe(element);
    const stopTheme = observeTheme(() => {
      term.options.theme = cssTheme();
    });

    const cols = term.cols || 100;
    const rows = term.rows || 24;
    const start =
      action.kind === "install"
        ? installHarness(action.harness, { cols, rows }, hostId)
        : signInHarness(
            action.harness,
            { switchAccount: action.kind === "switchAccount", cols, rows },
            hostId,
          );

    void start
      .then((res) => {
        if (cancelled) {
          void api.closeTerminal(res.terminalId).catch(() => {});
          return;
        }
        terminalId = res.terminalId;
        commandText = res.command;
        const queued = earlyOutput.get(res.terminalId);
        if (queued) term.write(queued);
        earlyOutput.clear();
        if (earlyExit.has(res.terminalId)) {
          const code = earlyExit.get(res.terminalId) ?? null;
          earlyExit.clear();
          handleExit(code);
        } else {
          earlyExit.clear();
          setState({ phase: "running", command: res.command });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = messageOf(err);
        term.write(`\r\nError: ${msg}\r\n`);
        setState({ phase: "error", message: msg });
      });

    return () => {
      cancelled = true;
      window.clearTimeout(resizeTimer);
      stopTheme();
      observer.disconnect();
      typed.dispose();
      resized.dispose();
      unsub();
      if (terminalId !== null && !exited) {
        void api.closeTerminal(terminalId).catch(() => {});
      }
      term.dispose();
    };
  }, [action, hostId]);

  const command = state.phase === "running" || state.phase === "exited" ? state.command : null;
  const succeeded = state.phase === "exited" && state.code === 0;
  const failed = disconnected || state.phase === "error" || (state.phase === "exited" && state.code !== 0);

  return (
    <div className="flex flex-col">
      <header className="flex flex-col gap-1 border-b border-border px-5 pt-4 pb-3.5 pr-12">
        <div className="flex items-center gap-2">
          <HarnessLogo harness={action.harness} size={16} className="shrink-0 text-primary" />
          <h2 className="text-[16px] font-semibold tracking-tight text-foreground">{titleOf(action)}</h2>
        </div>
        <p className="text-[12.5px] text-muted-foreground">{descriptionOf(action)}</p>
        {command !== null ? (
          <code className="mt-1 inline-block w-fit max-w-full truncate rounded bg-muted px-2 py-0.5 font-mono text-[11.5px] text-muted-foreground">
            $ {command}
          </code>
        ) : null}
      </header>

      <div className="bg-background px-3 py-2.5">
        <div
          ref={containerRef}
          aria-label={`${titleOf(action)} terminal`}
          className="h-[320px] w-full overflow-hidden rounded-md border border-border bg-inset p-1.5"
        />
      </div>

      <footer className="flex items-center justify-between gap-3 border-t border-border px-5 py-3">
        <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
          {disconnected ? (
            <>
              <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
              <span className="truncate text-destructive">Connection to host lost.</span>
            </>
          ) : state.phase === "starting" || state.phase === "running" ? (
            <>
              <Spinner className="size-3.5 shrink-0" />
              <span className="truncate text-muted-foreground">
                {state.phase === "starting" ? "Starting…" : "Running — interact with any prompts above."}
              </span>
            </>
          ) : succeeded ? (
            <>
              <CheckCircle2 aria-hidden className="size-4 shrink-0 text-state-open" />
              <span className="truncate text-foreground">
                {action.kind === "install" ? `${action.name} installed.` : `${action.name} sign-in completed.`}
              </span>
            </>
          ) : (
            <>
              <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
              <span className="truncate text-destructive">
                {state.phase === "error"
                  ? state.message
                  : `Exited with code ${state.code ?? "unknown"}.`}
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {failed ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetry} className="gap-1.5">
              <RotateCw aria-hidden className="size-3.5" />
              Retry
            </Button>
          ) : null}
          {succeeded ? (
            <Button type="button" size="sm" onClick={onClose}>
              Done
            </Button>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              {busy && !disconnected ? "Cancel" : "Close"}
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
}

/**
 * Modal hosting a live interactive PTY terminal for installing a coding agent CLI globally or signing in /
 * switching accounts. Shared between first-time setup and Settings → Harnesses.
 */
export function HarnessTerminalDialog({
  action,
  hostId,
  onClose,
  onFinished,
}: {
  action: HarnessTerminalAction | null;
  hostId?: string | null;
  onClose: () => void;
  onFinished: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);

  return (
    <Dialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!busy}
        mobileDrawer={false}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        className="max-w-[min(720px,calc(100vw-2rem))] gap-0 overflow-hidden rounded-[12px] border-panel-border bg-background p-0 sm:max-w-[min(720px,calc(100vw-2rem))]"
      >
        <DialogTitle className="sr-only">{action ? titleOf(action) : "Coding agent terminal"}</DialogTitle>
        <DialogDescription className="sr-only">
          {action ? descriptionOf(action) : "Interactive terminal for managing a coding agent."}
        </DialogDescription>
        {action !== null ? (
          <HarnessTerminalSession
            key={`${action.harness}:${action.kind}:${attempt}`}
            action={action}
            hostId={hostId}
            onFinished={onFinished}
            onBusyChange={setBusy}
            onRetry={() => setAttempt((count) => count + 1)}
            onClose={onClose}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
