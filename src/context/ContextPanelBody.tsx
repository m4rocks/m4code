import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  ExternalLink,
  FileCode,
  FolderOpen,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Search,
  SquareTerminal,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useFind } from "@/chat/find";
import { useChatJump } from "@/chat/jump";
import { collectTurnOutline } from "@/chat/timeline.logic";
import { recentProjectId } from "@/composer/controls.logic";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { settingCount, settingFlag } from "@/settings/settings.logic";
import { useShellLayout } from "@/shell/layout";
import { useShellView } from "@/shell/view";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Panel, PanelLabel, PanelRow, PanelRows } from "@/ui/panel";

import { formatCost, formatPercent, formatTokens } from "./format.logic";
import { contextFraction } from "./usage.logic";
import { CreatePrRow } from "./GitRows";
import { useGitStatus } from "./useGitStatus";

/**
 * The right sidebar, as the old app drew it: a stack of outlined cards on the flat surface — the actions on the
 * folder in front of you (the open session's, or on the Welcome screen the project a new session would start in),
 * the agent's outline, and the session's status.
 */

type GitOp = "commit" | "pull";

/** Run something that talks to the host, saying what failed when it does. */
async function attempt(work: () => Promise<unknown>, failure: string): Promise<void> {
  try {
    await work();
  } catch (cause) {
    toast.error(failure, { description: messageOf(cause) });
  }
}

function Lead({ icon: Icon, busy }: { icon: LucideIcon; busy?: boolean }) {
  return busy === true ? (
    <Loader2 aria-hidden className="size-[14px] shrink-0 animate-spin text-muted-foreground" />
  ) : (
    <Icon aria-hidden className="size-[14px] shrink-0 text-muted-foreground" />
  );
}

function ActionRow({
  icon,
  label,
  busy = false,
  disabled = false,
  active = false,
  onClick,
}: {
  icon: LucideIcon;
  label: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <PanelRow onClick={onClick} active={active} disabled={disabled || busy}>
      <Lead icon={icon} busy={busy} />
      <span className={cn("min-w-0 flex-1 truncate", disabled ? "text-subtle-foreground" : "text-foreground")}>
        {label}
      </span>
    </PanelRow>
  );
}

function useTargetFolder(): { cwd: string | null; threadStatus: Parameters<typeof useGitStatus>[1] } {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const targetId = useNewSessionTarget((state) => state.projectId);
  if (thread) return { cwd: thread.cwd, threadStatus: thread.status };
  const projectId =
    projects.some((project) => project.id === targetId) ? targetId : recentProjectId(projects, Object.values(threads));
  return { cwd: projects.find((project) => project.id === projectId)?.path ?? null, threadStatus: null };
}

/** "Open in VS Code", plus the picker at its right edge for the other editor. */
function OpenInEditor({ cwd }: { cwd: string | null }) {
  const client = useQueryClient();
  const editors = useQuery({ queryKey: ["editors"], queryFn: () => api.editors(), staleTime: 60_000 });
  const available = (editors.data ?? []).filter((editor) => editor.available);
  const preferred = available.find((editor) => editor.preferred) ?? available[0];
  if (cwd === null || preferred === undefined) return null;
  return (
    <div className="flex items-center gap-px">
      <div className="min-w-0 flex-1">
        <PanelRow
          title={preferred.label}
          onClick={() => void attempt(() => api.openEditor(cwd), "Could not open the editor")}
        >
          <Lead icon={ExternalLink} />
          <span className="min-w-0 flex-1 truncate text-foreground">Open in {preferred.label}</span>
        </PanelRow>
      </div>
      {available.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Choose an editor"
              className="grid size-[22px] shrink-0 cursor-pointer place-items-center rounded-[6px] text-muted-foreground outline-none hover:bg-row-hover hover:text-foreground"
            >
              <ChevronDown aria-hidden className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {available.map((editor) => (
              <DropdownMenuItem
                key={editor.id}
                onSelect={() => {
                  // The host remembers the pick, and this row names it: re-read the list instead of waiting out the cache.
                  void attempt(() => api.openEditor(cwd, editor.id), "Could not open the editor").then(() =>
                    client.invalidateQueries({ queryKey: ["editors"] }),
                  );
                }}
              >
                {editor.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

function Actions() {
  const { cwd, threadStatus } = useTargetFolder();
  const git = useGitStatus(cwd, threadStatus);
  const threadId = useSelection((state) => state.threadId);
  const expanded = useShellLayout((state) => state.expanded);
  const terminalOpen = useShellLayout((state) => state.terminalOpen);
  const githubOpen = useShellView((state) => state.main === "github");
  const [busy, setBusy] = useState<GitOp | null>(null);
  const [continuing, setContinuing] = useState(false);

  const status = git.status;
  const dirty = (status?.files.length ?? 0) > 0;
  const ahead = status?.ahead ?? 0;
  const isRepo = status !== null;
  const nothing = isRepo && !dirty && ahead === 0;

  const run = async (op: GitOp, work: () => Promise<string>, failure: string) => {
    setBusy(op);
    try {
      toast.success(await work());
    } catch (cause) {
      toast.error(failure, { description: messageOf(cause) });
    } finally {
      setBusy(null);
      git.reload();
    }
  };

  const commitAndPush = (folder: string) =>
    run(
      "commit",
      async () => {
        // Committed work only needs pushing; otherwise the message is written for the change, as the old app did.
        if (!dirty) return api.push(folder);
        const message = await api.generateCommitMessage(folder);
        return api.commit(folder, message, true);
      },
      "Could not commit and push",
    );

  const continueFresh = async (id: string) => {
    setContinuing(true);
    try {
      // The host summarises the session and starts the new one seeded with that summary, as the old app did.
      const fresh = await api.continueFresh(id);
      useSelection.getState().select(fresh.id);
    } catch (cause) {
      toast.error("Could not continue in a fresh session", { description: messageOf(cause) });
    } finally {
      setContinuing(false);
    }
  };

  return (
    <Panel>
      <PanelLabel>Actions</PanelLabel>
      <PanelRows>
        <OpenInEditor cwd={cwd} />
        <ActionRow
          icon={FileCode}
          label="Editor mode"
          active={expanded === "editor"}
          disabled={cwd === null}
          onClick={() => useShellLayout.getState().toggleExpanded("editor")}
        />
        <ActionRow
          icon={FolderOpen}
          label="Open folder"
          disabled={cwd === null}
          onClick={() => cwd !== null && void attempt(() => api.revealFolder(cwd), "Could not open the folder")}
        />
        {cwd !== null && isRepo ? (
          <>
            <ActionRow
              icon={GitCommitHorizontal}
              label={
                busy === "commit" ? (
                  "Committing…"
                ) : nothing ? (
                  <>
                    Commit &amp; Push <span className="text-subtle-foreground">· nothing to commit or push</span>
                  </>
                ) : (
                  "Commit & Push"
                )
              }
              busy={busy === "commit"}
              disabled={busy !== null || nothing}
              onClick={() => void commitAndPush(cwd)}
            />
            <ActionRow
              icon={ArrowDownToLine}
              label={busy === "pull" ? "Pulling…" : "Pull"}
              busy={busy === "pull"}
              disabled={busy !== null}
              onClick={() => void run("pull", () => api.pull(cwd), "Could not pull")}
            />
            <CreatePrRow cwd={cwd} threadId={threadId} />
          </>
        ) : null}
        <ActionRow
          icon={terminalOpen ? Terminal : SquareTerminal}
          label={terminalOpen ? "Hide shell" : "Show shell"}
          active={terminalOpen}
          onClick={() => useShellLayout.getState().toggleTerminal()}
        />
        <ActionRow
          icon={Search}
          label="Find in session"
          disabled={threadId === null}
          onClick={() => useFind.getState().openFind()}
        />
        <ActionRow
          icon={CornerDownRight}
          label={continuing ? "Continuing in fresh session…" : "Continue in fresh session"}
          busy={continuing}
          disabled={threadId === null}
          onClick={() => threadId !== null && void continueFresh(threadId)}
        />
        <ActionRow
          icon={GitPullRequest}
          label="GitHub"
          active={githubOpen}
          disabled={cwd === null}
          onClick={() => useShellView.getState().openGithub(cwd)}
        />
      </PanelRows>
    </Panel>
  );
}

/** The agent's own outline: turn number, then the first line of the prompt. */
/** The old app's turn outline: one row per prompt the reader typed, a click scrolls the chat to it. */
function Outline() {
  const threadId = useSelection((state) => state.threadId);
  const entries = useAppStore((state) => (threadId === null ? undefined : state.details[threadId]?.entries));
  const [collapsed, setCollapsed] = useState(false);
  const items = useMemo(() => (entries === undefined ? [] : collectTurnOutline(entries)), [entries]);
  if (items.length === 0) return null;
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <Panel>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((open) => !open)}
        className="flex shrink-0 items-center justify-between gap-2 rounded-[6px] px-2 pt-1 text-[10.5px] font-semibold text-subtle-foreground uppercase outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover"
      >
        <span className="flex min-w-0 items-center gap-1">
          <Chevron aria-hidden className="size-3 shrink-0" />
          <span className="min-w-0 truncate">Outline</span>
        </span>
        <span className="shrink-0 tabular-nums">{items.length}</span>
      </button>
      {collapsed ? null : (
        <PanelRows className="scroll-thin max-h-[240px] overflow-y-auto">
          {items.map((item) => (
            <PanelRow key={`outline-${item.index}`} onClick={() => useChatJump.getState().jumpTo(item.index)}>
              <span className="w-[22px] shrink-0 text-[11px] tabular-nums text-subtle-foreground">#{item.turn}</span>
              <span className="min-w-0 flex-1 truncate text-foreground">{item.preview}</span>
            </PanelRow>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}

/**
 * A window's share as the old app's `meter`: a label row, a 5px track with the fill and the compaction tick standing
 * past it, then the caption and where compaction runs.
 */
function Meter({
  label,
  fraction,
  caption,
  mark,
}: {
  label: string;
  fraction: number | null;
  caption: string;
  mark: number | null;
}) {
  const value = fraction ?? 0;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[10.5px] font-semibold text-subtle-foreground uppercase">{label}</span>
        <span
          className={cn("text-[13px] tabular-nums", fraction === null ? "text-subtle-foreground" : "text-foreground")}
        >
          {fraction === null ? "—" : formatPercent(fraction)}
        </span>
      </div>
      <div className="relative h-[5px] w-full rounded-[3px] bg-row-hover">
        <div
          className={cn(
            "h-full rounded-[3px]",
            value >= 0.9 ? "bg-destructive" : value >= 0.7 ? "bg-warning" : "bg-primary",
          )}
          style={{ width: `${Math.round(value * 100)}%` }}
        />
        {mark === null ? null : (
          <div
            aria-hidden
            className="absolute -top-[3px] -ml-[2px] flex h-[11px] w-[4px] justify-center rounded-[2px] bg-background"
            style={{ left: `${mark}%` }}
          >
            <div className="h-full w-[2px] rounded-[1px] bg-muted-foreground" />
          </div>
        )}
      </div>
      <div className="flex items-baseline justify-between gap-2 text-[12.5px] text-subtle-foreground">
        <span className="min-w-0 truncate">{caption}</span>
        {mark === null ? null : <span className="shrink-0">compacts at {Math.round(mark)}%</span>}
      </div>
    </div>
  );
}

/** `124k of 200k tokens`, in whole thousands as the old app read it: 124,900 tokens is 124k, never 125k. */
export function contextCaption(used: number, size: number): string {
  return `${Math.trunc(used / 1000)}k of ${Math.trunc(size / 1000)}k tokens`;
}

function Status() {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const settings = useAppStore((state) => state.settings);
  const fraction = thread ? contextFraction(thread.context ?? null) : null;
  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = settingCount(settings, "auto_compact_threshold", 90, { min: 50, max: 95 });

  if (!thread) {
    return (
      <Panel>
        <PanelLabel>Status</PanelLabel>
        <div className="px-2 pb-1">
          <Meter label="Context" fraction={null} caption="no session" mark={null} />
        </div>
      </Panel>
    );
  }

  const context = thread.context ?? null;
  return (
    <Panel>
      <PanelLabel>Status</PanelLabel>
      <div className="px-2 pb-1">
        <Meter
          label="Context"
          fraction={fraction}
          caption={
            context === null
              ? "no reading yet"
              : context.size > 0
                ? contextCaption(context.used, context.size)
                : `${formatTokens(context.used)} tokens`
          }
          mark={autoCompact && context !== null ? threshold : null}
        />
      </div>
      <PanelRows>
        <div className="flex min-h-6 items-center justify-between gap-2.5 px-2 text-[12px]">
          <span className="shrink-0 text-muted-foreground">Auto-compact</span>
          <span className="min-w-0 truncate text-subtle-foreground">{autoCompact ? "On" : "Off"} (global)</span>
        </div>
        <div className="flex min-h-6 items-center justify-between gap-2.5 px-2 text-[12px]">
          <span className="shrink-0 text-muted-foreground">Tokens</span>
          <span className="min-w-0 truncate tabular-nums text-subtle-foreground">{formatTokens(thread.tokens)}</span>
        </div>
        <div className="flex min-h-6 items-center justify-between gap-2.5 px-2 text-[12px]">
          <span className="shrink-0 text-muted-foreground">Cost</span>
          <span className="min-w-0 truncate tabular-nums text-subtle-foreground">
            {formatCost(thread.costUsd) ?? "—"}
          </span>
        </div>
      </PanelRows>
    </Panel>
  );
}

export function ContextPanelBody() {
  return (
    // The left edge has the resize gutter; the right and the foot get the same gap, so no card touches the window.
    <div className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto pr-[var(--panel-gap)] pb-[var(--panel-gap)]">
      <Actions />
      <Outline />
      <Status />
    </div>
  );
}
