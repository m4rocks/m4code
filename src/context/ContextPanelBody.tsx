import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  ChevronDown,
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
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useFind } from "@/chat/find";
import { recentProjectId } from "@/composer/controls.logic";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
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
import { useGitStatus } from "./useGitStatus";

/**
 * The right sidebar, as the old app drew it: a stack of outlined cards on the flat surface — the actions on the
 * folder in front of you (the open session's, or on the Welcome screen the project a new session would start in),
 * the agent's outline, and the session's status.
 */

type GitOp = "commit" | "pull";

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Run something that talks to the host, saying what failed when it does. */
async function attempt(work: () => Promise<unknown>, failure: string): Promise<void> {
  try {
    await work();
  } catch (cause) {
    toast.error(failure, { description: describe(cause) });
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
                onSelect={() => void attempt(() => api.openEditor(cwd, editor.id), "Could not open the editor")}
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
      toast.error(failure, { description: describe(cause) });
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
      const entries = useAppStore.getState().details[id]?.entries ?? [];
      const child = await api.forkThread(id, entries.length);
      useSelection.getState().select(child.id);
    } catch (cause) {
      toast.error("Could not continue in a fresh session", { description: describe(cause) });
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
          onClick={() => useShellView.getState().openGithub()}
        />
      </PanelRows>
    </Panel>
  );
}

/** The agent's own outline: turn number, then the first line of the prompt. */
function Outline() {
  const threadId = useSelection((state) => state.threadId);
  const plan = useAppStore((state) => (threadId === null ? undefined : state.details[threadId]?.state?.plan)) ?? [];
  if (plan.length === 0) return null;
  return (
    <Panel>
      <PanelLabel>
        <span className="min-w-0 flex-1">Outline</span>
        <span className="shrink-0 tabular-nums">{plan.length}</span>
      </PanelLabel>
      <PanelRows>
        {plan.map((item, index) => (
          <PanelRow key={`${index}:${item.text}`}>
            <span className="w-[22px] shrink-0 text-[11px] tabular-nums text-subtle-foreground">#{index + 1}</span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                item.status === "completed" ? "text-subtle-foreground" : "text-foreground",
              )}
            >
              {item.text}
            </span>
          </PanelRow>
        ))}
      </PanelRows>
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

/** `124k of 200k tokens`: the old app's integer thousands, so the caption never moves as the reading climbs. */
function contextCaption(used: number, size: number): string {
  return `${Math.round(used / 1000)}k of ${Math.round(size / 1000)}k tokens`;
}

function Status() {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const settings = useAppStore((state) => state.settings);
  const fraction = thread ? contextFraction(thread.context ?? null) : null;
  const threshold = Number((settings as { auto_compact_threshold?: unknown } | null)?.auto_compact_threshold ?? 90);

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
          mark={context === null ? null : threshold}
        />
      </div>
      <PanelRows>
        <div className="flex min-h-6 items-center justify-between gap-2.5 px-2 text-[12px]">
          <span className="shrink-0 text-muted-foreground">Auto-compact</span>
          <span className="min-w-0 truncate tabular-nums text-subtle-foreground">{threshold}% (global)</span>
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
    <div className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto">
      <Actions />
      <Outline />
      <Status />
    </div>
  );
}
