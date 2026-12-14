import { Plus, X } from "lucide-react";
import { useEffect } from "react";

import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import {
  HOME_SCOPE,
  preferredCwd,
  scopeIn,
  useCurrentScope,
  useTerminalOpen,
  useTerminals,
  type TerminalTab,
} from "./tabs.logic";
import { TerminalSurface } from "./TerminalSurface";

/**
 * The terminal pane: one `TerminalSurface` per tab, each backed by a shell process on the host, and each session
 * with tabs of its own (`tabs.logic`).
 *
 * A shell lives exactly as long as its tab: hiding the pane in `PaneLayout` collapses the panel and leaves the
 * xterms, and the processes behind them, alone. Only the tab's close button, or the shell exiting, ends one.
 */

function shellExitNotice(code: number | null | "disconnected"): string {
  const reason =
    code === "disconnected"
      ? "the connection to the host dropped, which closed this shell"
      : code === null
        ? "the shell ended"
        : `the shell exited with code ${code}`;
  return `\r\n[${reason}]\r\n`;
}

function TerminalView({
  tab,
  scope,
  active,
  connected,
}: {
  tab: TerminalTab;
  scope: string;
  active: boolean;
  connected: boolean;
}) {
  const { key, cwd } = tab;
  return (
    <TerminalSurface
      key={`${key}:${cwd}:${scope}`}
      open={({ cols, rows }) => {
        // The shell runs on the host of the session it belongs to, which need not be the one on screen: a session in
        // the background that moves into a worktree opens its shell again there.
        const owner = scope === HOME_SCOPE ? null : (useAppStore.getState().threadHosts[scope] ?? null);
        return api.openTerminal(cwd, cols, rows, owner).then((opened) => opened.id);
      }}
      onOpen={(hostId) => useTerminals.getState().attach(key, hostId)}
      onExit={(code, hostId) => useTerminals.getState().exit(hostId, code === "disconnected" ? null : code)}
      formatExit={shellExitNotice}
      formatError={(error) => `\r\n[cannot open a shell here: ${String(error)}]\r\n`}
      active={active}
      shouldFocus={() => useTerminals.getState().takeFocus(key)}
      allowAppShortcuts
      connected={connected}
      className="absolute inset-0"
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
  const scope = useCurrentScope();
  const scopes = useTerminals((state) => state.scopes);
  const { tabs, activeKey } = scopeIn({ scopes }, scope);
  const threadId = useSelection((state) => state.threadId);
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const home = useAppStore((state) => state.welcome?.home ?? null);
  const status = useAppStore((state) => state.status);
  const paneOpen = useTerminalOpen();
  const connected = status === "open";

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
              connected={connected}
            />
          )),
        )}
      </div>
    </div>
  );
}
