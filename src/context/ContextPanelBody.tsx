import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  CircleAlert,
  CircleDot,
  CornerDownRight,
  ExternalLink,
  FileCode,
  FolderOpen,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useFind } from "@/chat/find/useFind";
import { HarnessLogo } from "@/components/HarnessLogo";
import { recentProjectId } from "@/composer/controls.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { AttachedGithub } from "@/protocol/AttachedGithub";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { patchThreadStateOptimistic, useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { settingCount, settingFlag } from "@/settings/settings.logic";
import { useShellLayout } from "@/shell/layout";
import { harnessColorClass, subagentsForThread, type SubagentItem } from "@/subagent/subagent.logic";
import { Button } from "@/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Panel, PanelLabel, PanelRow, PanelRows } from "@/ui/panel";
import { Separator } from "@/ui/separator";
import { Spinner } from "@/ui/spinner";

import { formatPercent, formatTokens } from "./format.logic";
import { contextFraction } from "./usage.logic";
import { useGitStatus } from "./useGitStatus";

/**
 * The right sidebar: a stack of outlined cards on the flat surface — the actions on the folder in front of you,
 * the active session's subagents (with harness icon, title, and live running step), attached GitHub issues and
 * pull requests, and the session's status.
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
    <Spinner className="size-[15px] shrink-0 text-muted-foreground" />
  ) : (
    <Icon aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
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
  // The row keeps its place while the list loads or no folder is chosen, so the rows under it never jump; only a
  // machine with no editor at all goes without it.
  if (editors.isSuccess && preferred === undefined) return null;
  if (cwd === null || preferred === undefined) {
    return (
      <PanelRow disabled>
        <Lead icon={ExternalLink} />
        <span className="min-w-0 flex-1 truncate text-foreground">Open in editor</span>
      </PanelRow>
    );
  }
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
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Choose an editor"
              className="size-7 text-muted-foreground hover:text-foreground"
            >
              <ChevronDown aria-hidden className="size-[13px]" />
            </Button>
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
  const narrow = useNarrow();
  const { cwd, threadStatus } = useTargetFolder();
  const git = useGitStatus(cwd, threadStatus);
  const threadId = useSelection((state) => state.threadId);
  const split = useShellLayout((state) => state.split);
  const [busy, setBusy] = useState<GitOp | null>(null);
  const [continuing, setContinuing] = useState(false);

  const status = git.status;
  const dirty = (status?.files.length ?? 0) > 0;
  const ahead = status?.ahead ?? 0;
  const isRepo = status !== null;
  const nothing = isRepo && !dirty && ahead === 0;
  // The git rows stand from the start and wait, disabled, for the folder's status: they leave only once the folder
  // turns out not to be a repository, so nothing below them moves while it loads.
  const showsGit = cwd !== null && git.error === null;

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
      {/* The folder, then git, then the session: one card, a hairline between the groups. */}
      <PanelRows>
        <OpenInEditor cwd={cwd} />
        {narrow ? null : (
          <ActionRow
            icon={FileCode}
            label="Editor mode"
            active={split?.kind === "editor"}
            disabled={cwd === null}
            onClick={() => useShellLayout.getState().toggleSplit({ kind: "editor" })}
          />
        )}
        <ActionRow
          icon={FolderOpen}
          label="Open folder"
          disabled={cwd === null}
          onClick={() => cwd !== null && void attempt(() => api.revealFolder(cwd), "Could not open the folder")}
        />
      </PanelRows>
      <Separator className="mx-2.5 data-[orientation=horizontal]:w-auto" />
      <PanelRows>
        {showsGit ? (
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
              disabled={!isRepo || busy !== null || nothing}
              onClick={() => void commitAndPush(cwd)}
            />
            <ActionRow
              icon={ArrowDownToLine}
              label={busy === "pull" ? "Pulling…" : "Pull"}
              busy={busy === "pull"}
              disabled={!isRepo || busy !== null}
              onClick={() => void run("pull", () => api.pull(cwd), "Could not pull")}
            />
          </>
        ) : null}
        <ActionRow
          icon={GitPullRequest}
          label="GitHub"
          active={split?.kind === "github"}
          disabled={cwd === null}
          onClick={() => useShellLayout.getState().toggleSplit({ kind: "github", cwd })}
        />
      </PanelRows>
      <Separator className="mx-2.5 data-[orientation=horizontal]:w-auto" />
      <PanelRows>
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
      </PanelRows>
    </Panel>
  );
}

function SubagentStatusIcon({ phase }: { phase: SubagentItem["phase"] }) {
  switch (phase) {
    case "running":
      return <Spinner className="size-[12px] shrink-0 text-info" />;
    case "waiting":
      return <span aria-label="Needs input" className="size-[7px] shrink-0 rounded-full bg-warning" />;
    case "done":
      return <Check aria-hidden className="size-[13px] shrink-0 text-success" />;
    case "failed":
      return <CircleAlert aria-hidden className="size-[13px] shrink-0 text-destructive" />;
    case "stopped":
      return <span aria-hidden className="size-[7px] shrink-0 rounded-full border border-subtle-foreground/60" />;
  }
}

/** Subagents belonging to the open session: harness icon, title, and live current step. Clicking opens the read-only pane. */
function SubagentsCard() {
  const threadId = useSelection((state) => state.threadId);
  const threads = useAppStore((state) => state.threads);
  const details = useAppStore((state) => state.details);
  const split = useShellLayout((state) => state.split);

  const items = useMemo(
    () => subagentsForThread(threadId, threads, details),
    [threadId, threads, details],
  );

  if (items.length === 0) return null;

  return (
    <Panel>
      <PanelLabel>
        <span>Subagents</span>
        <span className="tabular-nums">{items.length}</span>
      </PanelLabel>
      <PanelRows>
        {items.map((item) => {
          const active =
            split?.kind === "subagent" &&
            split.threadId === item.threadId &&
            (split.toolCallId ?? null) === item.toolCallId;
          const running = item.phase === "running";
          return (
            <button
              key={item.key}
              type="button"
              onClick={() =>
                useShellLayout
                  .getState()
                  .toggleSplit({ kind: "subagent", threadId: item.threadId, toolCallId: item.toolCallId })
              }
              title={`${item.title} — ${item.currentStep}`}
              className={cn(
                "flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
                active && "bg-row-active",
              )}
            >
              <span className="mt-0.5 shrink-0">
                <HarnessLogo harness={item.harness} size={14} className={harnessColorClass(item.harness)} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span
                  className={cn(
                    "min-w-0 truncate text-[13.5px] leading-[1.3] font-medium",
                    running ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {item.title}
                </span>
                <span
                  className={cn(
                    "min-w-0 truncate text-[12px] leading-[1.3]",
                    running ? "text-muted-foreground shimmer" : "text-subtle-foreground",
                  )}
                >
                  {item.currentStep}
                </span>
              </span>
              <span className="mt-1 shrink-0">
                <SubagentStatusIcon phase={item.phase} />
              </span>
            </button>
          );
        })}
      </PanelRows>
    </Panel>
  );
}

function GithubItemIcon({ item }: { item: AttachedGithub }) {
  if (item.pull) {
    if (item.state === "merged") {
      return <GitMerge aria-hidden className="size-[14px] shrink-0 text-state-merged" />;
    }
    const tone =
      item.state === "open"
        ? "text-state-open"
        : item.state === "closed"
          ? "text-state-closed"
          : "text-muted-foreground";
    return <GitPullRequest aria-hidden className={cn("size-[14px] shrink-0", tone)} />;
  }
  const tone =
    item.state === "open"
      ? "text-state-open"
      : item.state === "closed"
        ? "text-state-merged"
        : "text-muted-foreground";
  return <CircleDot aria-hidden className={cn("size-[14px] shrink-0", tone)} />;
}

/** GitHub issues and pull requests attached to the active session: click to open, × to detach. */
function AttachedGithubCard() {
  const threadId = useSelection((state) => state.threadId);
  const { cwd } = useTargetFolder();
  const platform = usePlatform();
  const attached = useAppStore((state) =>
    threadId === null ? undefined : state.details[threadId]?.state?.attachedGithub,
  );

  if (threadId === null || !attached || attached.length === 0) return null;

  const openItem = (item: AttachedGithub) => {
    if (item.repo) {
      const segment = item.pull ? "pull" : "issues";
      const url = `https://github.com/${item.repo}/${segment}/${item.number}`;
      void platform?.openExternal(url).catch((cause: unknown) => {
        toast.error("Could not open on GitHub", { description: messageOf(cause) });
      });
      return;
    }
    useShellLayout.getState().openSplit({
      kind: "github",
      cwd,
      item: { pull: item.pull, number: item.number },
    });
  };

  const detach = (item: AttachedGithub) => {
    const rollback = patchThreadStateOptimistic(threadId, (current) => ({
      ...current,
      attachedGithub: (current.attachedGithub ?? []).filter(
        (candidate) =>
          !(
            (candidate.repo ?? "").toLowerCase() === (item.repo ?? "").toLowerCase() &&
            candidate.pull === item.pull &&
            candidate.number === item.number
          ),
      ),
    }));
    void api.detachGithub(threadId, item).catch((cause: unknown) => {
      rollback?.();
      toast.error("Could not detach GitHub item", { description: messageOf(cause) });
    });
  };

  return (
    <Panel>
      <PanelLabel>
        <span>GitHub</span>
        <span className="tabular-nums">{attached.length}</span>
      </PanelLabel>
      <PanelRows>
        {attached.map((item) => {
          const refLabel = `${item.repo ?? ""}#${item.number}`;
          const suffix =
            item.state === "closed" ? " (closed)" : item.state === "merged" ? " (merged)" : "";
          const key = `${item.repo ?? ""}:${item.pull ? "pr" : "issue"}:${item.number}`;
          return (
            <div
              key={key}
              className="group flex min-w-0 items-center gap-1 rounded-md transition-colors hover:bg-accent"
            >
              <button
                type="button"
                onClick={() => openItem(item)}
                title={item.title ? `${refLabel} ${item.title}${suffix}` : refLabel}
                className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 pl-2.5 text-left text-[13.5px] leading-[1.35] outline-none focus-visible:bg-accent"
              >
                <GithubItemIcon item={item} />
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium text-muted-foreground">{refLabel}</span>
                  {item.title ? (
                    <span className="ml-1.5 text-foreground">
                      {item.title}
                      {suffix ? <span className="text-subtle-foreground">{suffix}</span> : null}
                    </span>
                  ) : (
                    <span className="ml-1.5 text-subtle-foreground">Loading…</span>
                  )}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Detach ${refLabel}`}
                title={`Detach ${refLabel}`}
                onClick={() => detach(item)}
                className="mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-sm text-subtle-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
              >
                <X aria-hidden className="size-[12.5px]" />
              </button>
            </div>
          );
        })}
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
        <span className="text-[11.5px] font-semibold text-subtle-foreground uppercase">{label}</span>
        <span
          className={cn("text-[14px] tabular-nums", fraction === null ? "text-subtle-foreground" : "text-foreground")}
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
      <div className="flex items-baseline justify-between gap-2 text-[13px] text-subtle-foreground">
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

/** The session's context window, the one reading the card keeps: its own label heads it. */
function Status() {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const settings = useAppStore((state) => state.settings);
  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = settingCount(settings, "auto_compact_threshold", 90, { min: 50, max: 95 });
  const context = thread?.context ?? null;

  return (
    <Panel>
      <div className="px-2.5 py-1">
        <Meter
          label="Context"
          fraction={thread ? contextFraction(context) : null}
          caption={
            !thread
              ? "no session"
              : context === null
                ? "no reading yet"
                : context.size > 0
                  ? contextCaption(context.used, context.size)
                  : `${formatTokens(context.used)} tokens`
          }
          mark={autoCompact && context !== null ? threshold : null}
        />
      </div>
    </Panel>
  );
}

export function ContextPanelBody() {
  return (
    // The left edge has the resize gutter; the right and the foot get the same gap, so no card touches the window.
    <div className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto pr-[var(--panel-gap)] pb-[var(--panel-gap)]">
      <Actions />
      <SubagentsCard />
      <AttachedGithubCard />
      <Status />
    </div>
  );
}
