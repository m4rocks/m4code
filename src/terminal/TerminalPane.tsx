import { Plus, X } from "lucide-react";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { findLiveRelay, useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { Button } from "@/ui/button";

import {
  HOME_SCOPE,
  preferredCwd,
  scopeIn,
  surfaceKeyOf,
  useCurrentScope,
  toggleTerminal,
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
 * xterms, and the processes behind them, alone. A tab's close button ends its shell, and a shell that exits
 * closes its tab. One lost with its connection stays on screen, ended, scrollback and all, until closed or
 * replaced by a new shell. On a host advertising `terminal-reattach-v1` a dropped connection does not end the
 * shell at all — the surface reattaches — and unmounting a tab that was not explicitly closed or replaced only
 * detaches its PTY, leaving it running for a reattach.
 */

function TerminalView({
  tab,
  scope,
  active,
}: {
  tab: TerminalTab;
  scope: string;
  active: boolean;
}) {
  const { key, cwd, clientTerminalId, ownerHostId: owner } = tab;
  const surfaceKey = surfaceKeyOf(tab, scope);
  // A host reached only through a live relay counts as connected: its shell stays interactive and reattaches
  // when the relay's link to it comes back.
  const connected = useAppStore((s) =>
    owner
      ? s.environments[owner]?.status === "open" || findLiveRelay(owner, s.environments) !== null
      : s.status === "open",
  );
  return (
    <>
      <TerminalSurface
        key={surfaceKey}
        open={({ cols, rows }) => {
          // The shell runs on the host of the session it belongs to, which need not be the one on screen: a session in
          // the background that moves into a worktree opens its shell again there. The clientTerminalId makes the
          // open idempotent, so a retry after a drop takes over this tab's shell instead of spawning a second one.
          return api.openTerminal(cwd, cols, rows, owner, clientTerminalId).then((opened) => opened.id);
        }}
        onOpen={(hostId) => useTerminals.getState().attach(key, hostId)}
        onExit={(code, hostId) => {
          const tabs = useTerminals.getState();
          if (code === "disconnected") tabs.disconnect(hostId);
          else tabs.exit(hostId);
        }}
        formatError={(error) => `\r\n[cannot open a shell here: ${String(error)}]\r\n`}
        active={active}
        shouldFocus={() => useTerminals.getState().takeFocus(key)}
        allowAppShortcuts
        connected={connected}
        ownerHostId={owner}
        isClosing={() => useTerminals.getState().isClosing(surfaceKey)}
        recoverFromStart={tab.recovered}
        className="absolute inset-0"
      />
      {tab.ended && active ? (
        <div className="absolute inset-x-0 bottom-3 flex justify-center">
          <Button size="sm" variant="secondary" disabled={!connected} onClick={() => useTerminals.getState().restart(key)}>
            {connected ? "New shell here" : "Waiting for the device…"}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function TabButton({ tab, active }: { tab: TerminalTab; active: boolean }) {
  const ended = tab.ended;
  return (
    <div
      className={cn(
        "group flex h-6 max-md:h-8 max-w-48 min-w-0 items-center gap-1 rounded-md pr-0.5 pl-2 text-xs transition-colors",
        active ? "bg-card text-foreground" : "text-muted-foreground hover:bg-row-hover",
      )}
    >
      <button
        type="button"
        role="tab"
        data-touch="off"
        aria-selected={active}
        aria-label={ended ? `${tab.title} (disconnected)` : tab.title}
        title={ended ? `${tab.cwd} (disconnected)` : tab.cwd}
        className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => useTerminals.getState().activate(tab.key)}
        onAuxClick={(event) => {
          // Only the middle button closes a tab; a right-click must leave the shell alone.
          if (event.button === 1) useTerminals.getState().close(tab.key);
        }}
      >
        <span className={cn("truncate", ended && "text-subtle-foreground")}>{tab.title}</span>
      </button>
      <Button
        size="icon-xs"
        variant="ghost"
        data-touch="off"
        aria-label={`Close ${tab.title}`}
        className="size-4 max-md:size-7 opacity-60 group-hover:opacity-100"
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
  // Only this session's folder and closed state steer the pane's own shell; an unrelated thread streaming must
  // not re-render every `TerminalView`. The whole threads record is never subscribed to directly.
  const threadCwd = useAppStore((state) => (threadId === null ? null : (state.threads[threadId]?.cwd ?? null)));
  const closed = useAppStore((state) => threadId !== null && state.threads[threadId]?.closedAt != null);
  // One shallow host map feeds both the shell's owner below and the follow-hosts effect, which must react to
  // any session being re-homed; a separate single-thread selector would only duplicate that subscription.
  const threadHosts = useAppStore(useShallow((state) => state.threadHosts));
  const threadHost = threadId === null ? null : (threadHosts[threadId] ?? null);
  const activeHost = useAppStore((state) => state.activeSessionHostId);
  const primaryHost = useAppStore((state) => state.primaryHostId);
  const newSessionHostId = useNewSessionTarget((state) => state.hostId);
  const newSessionExplicitHost = useNewSessionTarget((state) => state.explicitHost);
  const newSessionEnv = useAppStore((state) =>
    newSessionHostId !== null ? state.environments[newSessionHostId] : undefined,
  );
  const paneOpen = useTerminalOpen();

  // The host a new shell in this scope would run on, resolved the way TerminalView resolves it, so the folder and
  // the connection always belong to the same desktop: the merged project list can lead with another desktop's
  // folder, and the primary's home is not every host's home. On Home the picked device wins over the active
  // host, which can still show a session's desktop until the composer syncs the pick.
  const ownerHostId = threadId === null
    ? (newSessionHostId ?? activeHost ?? primaryHost)
    : (threadHost ?? activeHost ?? primaryHost);
  const ownerEnv = useAppStore((state) => (ownerHostId !== null ? state.environments[ownerHostId] : undefined));

  const cwd = closed ? null : preferredCwd({
    threadCwd,
    projects: ownerEnv?.projects ?? [],
    home: ownerEnv?.welcome?.home ?? null,
  });

  // A session that moves into a worktree, or back, takes its shells with it. Shallow-compared, so another
  // session's streaming (a new summary object with the same folder) does not re-run this or re-render the pane.
  const threadFolders = useAppStore(useShallow((state) => {
    const folders: Record<string, string | null> = {};
    for (const thread of Object.values(state.threads)) {
      folders[thread.id] = thread.closedAt == null ? thread.cwd : null;
    }
    return folders;
  }));
  useEffect(() => {
    useTerminals.getState().follow(threadFolders);
  }, [threadFolders]);

  // A scope whose host explicitly changes takes its shells with it: a session re-homed to another desktop
  // (threadHosts), or a different device picked in the new-session composer (useNewSessionTarget). Selecting a
  // session changes activeSessionHostId but neither of these, so hidden shells stay on their own host. An
  // auto-latched Home host (a disconnect fallback) does not move shells either — only an explicit pick does,
  // so a dropped connection leaves the scrollback on screen instead of discarding it. A moved Home scope also
  // gets a folder on the new host: the old host's path may not exist there. Until the new host's environment
  // has loaded, its folders are unknown and the tabs stay put; the effect reruns when it arrives.
  useEffect(() => {
    const owners: Record<string, string | null> = { ...threadHosts };
    const cwds: Record<string, string | null> = {};
    if (newSessionHostId !== null && newSessionExplicitHost && newSessionEnv !== undefined) {
      const home = preferredCwd({
        threadCwd: null,
        projects: newSessionEnv.projects ?? [],
        home: newSessionEnv.welcome?.home ?? null,
      });
      // Until a folder on the new host is known, the tabs stay put; the effect reruns when one arrives.
      if (home !== null) {
        owners[HOME_SCOPE] = newSessionHostId;
        cwds[HOME_SCOPE] = home;
      }
    }
    useTerminals.getState().followHosts(owners, cwds);
  }, [threadHosts, newSessionHostId, newSessionExplicitHost, newSessionEnv]);

  // A session's first shell opens when its pane is first shown, in the session's folder; the runtime answers
  // `host.hello` first. The pane stays mounted while hidden, so it must not start a shell nobody asked for.
  // While the scope has stored tabs waiting for their owner's welcome, the first shell waits too: the stored
  // ones come back first, and a fresh shell here would take their place.
  const pendingRestore = useTerminals((state) => state.pending[scope] === true);
  useEffect(() => {
    if (!paneOpen || cwd === null || pendingRestore) return;
    if (scopeIn(useTerminals.getState(), scope).tabs.length > 0) return;
    useTerminals.getState().add(scope, cwd, ownerHostId);
  }, [cwd, paneOpen, scope, ownerHostId, pendingRestore]);

  const openTab = () => {
    if (cwd === null) return;
    useTerminals.getState().add(scope, cwd, ownerHostId);
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-card md:rounded-[var(--panel-radius)]">
      <div className="flex h-9 shrink-0 items-center gap-1 bg-card-header pr-2.5 pl-1.5 max-md:h-11">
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
          className="shrink-0 max-md:size-9"
          aria-label="New terminal"
          title={closed ? "Reopen this session to open a terminal" : cwd === null ? "No folder to open a shell in yet" : `New shell in ${cwd}`}
          disabled={cwd === null}
          onClick={openTab}
        >
          <Plus />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          data-touch="off"
          className="shrink-0"
          aria-label="Hide the terminal"
          title="Hide the terminal; its shells keep running"
          onClick={toggleTerminal}
        >
          <X />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {tabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <p>{closed ? "Reopen this session to open a terminal." : "No shell is open."}</p>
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
