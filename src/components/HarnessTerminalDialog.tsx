import { CheckCircle2, CircleAlert, LogIn, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { activeSessionHostId } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { installHarness, signInHarness } from "@/settings/harness/harnessApi";
import { TerminalSurface } from "@/terminal/TerminalSurface";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Spinner } from "@/ui/spinner";

export type HarnessTerminalKind = "install" | "update" | "signIn" | "switchAccount";

export interface HarnessTerminalAction {
  harness: Harness;
  name: string;
  kind: HarnessTerminalKind;
}

function titleOf(action: HarnessTerminalAction): string {
  switch (action.kind) {
    case "update":
      return `Update ${action.name}`;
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
    case "update":
      return "Updating the global installation on this device.";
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

function actionExitNotice(code: number | null | "disconnected"): string {
  if (code === "disconnected") return "\r\n[connection to host lost]\r\n";
  if (code === 0) return "\r\n[completed]\r\n";
  if (code === null) return "\r\n[process ended]\r\n";
  return `\r\n[exited with code ${code}]\r\n`;
}

type RunState =
  | { phase: "starting" }
  | { phase: "running"; command: string }
  | { phase: "exited"; command: string; code: number | null }
  | { phase: "error"; message: string };

function HarnessTerminalSession({
  action,
  hostId,
  narrow,
  onFinished,
  onBusyChange,
  onRetry,
  onNextAction,
  onClose,
}: {
  action: HarnessTerminalAction;
  hostId?: string | null;
  narrow: boolean;
  onFinished: () => void;
  onBusyChange: (busy: boolean) => void;
  onRetry: () => void;
  onNextAction?: (action: HarnessTerminalAction) => void;
  onClose: () => void;
}) {
  const commandRef = useRef("");
  const [state, setState] = useState<RunState>({ phase: "starting" });
  const [owner] = useState(() => hostId ?? activeSessionHostId());
  const connectionStatus = useAppStore((s) => owner ? s.environments[owner]?.status : s.status);
  const busy = state.phase === "starting" || state.phase === "running";

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  const disconnected = busy && connectionStatus !== "open";
  const command = state.phase === "running" || state.phase === "exited" ? state.command : null;
  const succeeded = state.phase === "exited" && state.code === 0;
  const failed = disconnected || state.phase === "error" || (state.phase === "exited" && state.code !== 0);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col">
      <header
        className={cn(
          "flex min-w-0 shrink-0 flex-col gap-1 pr-12 pb-3",
          narrow ? "px-4 pt-[max(1rem,env(safe-area-inset-top))]" : "px-5 pt-4",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <HarnessLogo harness={action.harness} size={16} className="shrink-0 text-primary" />
          <h2 className="min-w-0 truncate text-[16px] font-semibold tracking-tight text-foreground">
            {titleOf(action)}
          </h2>
        </div>
        <p className="text-[12.5px] text-muted-foreground">{descriptionOf(action)}</p>
        {command !== null ? (
          <code className="mt-1 inline-block w-fit max-w-full truncate rounded bg-muted px-2 py-0.5 font-mono text-[11.5px] text-muted-foreground">
            $ {command}
          </code>
        ) : null}
      </header>

      <div className={cn("min-w-0 bg-background px-3 py-2.5", narrow && "flex min-h-0 flex-1 flex-col")}>
        <TerminalSurface
          open={async ({ cols, rows }) => {
            const res =
              action.kind === "install" || action.kind === "update"
                ? await installHarness(action.harness, { cols, rows }, owner)
                : await signInHarness(
                    action.harness,
                    { switchAccount: action.kind === "switchAccount", cols, rows },
                    owner,
                  );
            commandRef.current = res.command;
            return res.terminalId;
          }}
          onOpen={() => {
            setState((prev) => (prev.phase === "starting" ? { phase: "running", command: commandRef.current } : prev));
          }}
          onExit={(code) => {
            if (code === "disconnected") {
              setState({ phase: "error", message: "Connection to host lost." });
              return;
            }
            setState({ phase: "exited", command: commandRef.current, code });
            onFinished();
          }}
          onError={(err) => setState({ phase: "error", message: messageOf(err) })}
          formatExit={actionExitNotice}
          formatError={(err) => `\r\nError: ${messageOf(err)}\r\n`}
          autoFocus
          connected={connectionStatus === "open"}
          ariaLabel={`${titleOf(action)} terminal`}
          className={cn(
            "w-full min-w-0 overflow-hidden rounded-[var(--panel-radius)] bg-card",
            narrow ? "min-h-0 flex-1" : "h-[min(320px,calc(100dvh-14rem))]",
          )}
        />
      </div>

      <footer
        className={cn(
          "flex min-w-0 shrink-0 items-center justify-between gap-3 py-3",
          narrow ? "px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))]" : "px-5",
        )}
      >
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
                {action.kind === "install" || action.kind === "update" ? `${action.name} ${action.kind === "update" ? "updated" : "installed"}.` : `${action.name} sign-in completed.`}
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
            action.kind === "install" && onNextAction ? (
              <>
                <Button type="button" variant="outline" size="sm" onClick={onClose}>
                  Done
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => onNextAction({ harness: action.harness, name: action.name, kind: "signIn" })}
                  className="gap-1.5"
                >
                  <LogIn aria-hidden className="size-3.5" />
                  Sign in
                </Button>
              </>
            ) : (
              <Button type="button" size="sm" onClick={onClose}>
                Done
              </Button>
            )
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
  onNextAction,
}: {
  action: HarnessTerminalAction | null;
  hostId?: string | null;
  onClose: () => void;
  onFinished: () => void;
  onNextAction?: (action: HarnessTerminalAction) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const narrow = useNarrow();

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
        style={narrow ? { top: "var(--vv-top, 0px)" } : undefined}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        className={
          narrow
            ? "inset-0 top-0 left-0 flex h-[var(--vvh,100dvh)] w-full min-w-0 max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-background p-0 sm:max-w-none data-[state=open]:zoom-in-100 data-[state=open]:slide-in-from-bottom-6"
            : "flex max-h-[calc(100dvh-2rem)] w-[min(720px,calc(100vw-2rem))] min-w-0 max-w-[min(720px,calc(100vw-2rem))] flex-col gap-0 overflow-hidden rounded-[12px] border-panel-border bg-background p-0 sm:max-w-[min(720px,calc(100vw-2rem))]"
        }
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
            narrow={narrow}
            onFinished={onFinished}
            onBusyChange={setBusy}
            onRetry={() => setAttempt((count) => count + 1)}
            onNextAction={onNextAction}
            onClose={onClose}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
