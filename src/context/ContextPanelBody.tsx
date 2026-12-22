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
  Gauge,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Network,
  PauseCircle,
  Search,
  X,
  type LucideIcon,
  SquareTerminal,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { continueFreshThread } from "@/chat/actions";
import { useFind } from "@/chat/find/useFind";
import { HarnessLogo } from "@/components/HarnessLogo";
import { ModelPicker, modelCatalog, type PickerModel } from "@/components/ModelPicker";
import { MeterBar } from "@/components/MeterBar";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { harnessColorClass, harnessMeterTone } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { Harness } from "@/protocol/Harness";
import { api, callForSession } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { patchThreadStateOptimistic, useAppStore } from "@/runtime/store";
import { resolveNewSessionTarget, useNewSessionTarget } from "@/sessions/newSession";
import { compactThresholdK, decodeModel, settingFlag, storedModel } from "@/settings/settings.logic";
import { APP_SHORTCUTS, formatShortcut } from "@/shell/commands/keybindings";
import { useShellLayout } from "@/shell/layout";
import { toggleTerminal, useTerminalOpen } from "@/terminal/tabs.logic";
import { isSubagentActive, subagentsForThread, type SubagentItem } from "@/subagent/subagent.logic";
import { Button } from "@/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Panel, PanelLabel, PanelRow, PanelRows } from "@/ui/panel";
import { Spinner } from "@/ui/spinner";

import { formatTokens } from "./format.logic";
import { contextFraction } from "./usage.logic";
import { useGitStatus } from "./useGitStatus";

type GitOp = "commit" | "pull";

async function attempt(work: () => Promise<unknown>, failure: string): Promise<void> {
  try {
    await work();
  } catch (cause) {
    toast.error(failure, { description: messageOf(cause) });
  }
}

function ActionRow({
  icon: Icon,
  label,
  busy = false,
  disabled = false,
  active = false,
  detail = null,
  onClick,
}: {
  icon: LucideIcon;
  label: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  active?: boolean;
  /** A short live fact at the end of the row, such as how many files are waiting. */
  detail?: string | null;
  onClick: () => void;
}) {
  return (
    <PanelRow onClick={onClick} active={active} disabled={disabled || busy}>
      {busy ? <Spinner className="size-[15px] shrink-0 text-muted-foreground" /> : <Icon aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />}
      <span className={cn("min-w-0 flex-1 truncate", disabled ? "text-subtle-foreground" : "text-foreground")}>{label}</span>
      {detail === null ? null : <span className="shrink-0 text-[12px] text-subtle-foreground tabular-nums">{detail}</span>}
    </PanelRow>
  );
}

function useTargetFolder(): {
  cwd: string | null;
  hostId: string | null;
  threadStatus: Parameters<typeof useGitStatus>[1];
} {
  const threadId = useSelection((s) => s.threadId);
  const thread = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]));
  const threadHosts = useAppStore((s) => s.threadHosts);
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const projects = useAppStore((s) => s.projects);
  const threads = useAppStore((s) => s.threads);
  const targetId = useNewSessionTarget((s) => s.projectId);
  const targetHostId = useNewSessionTarget((s) => s.hostId);
  if (thread) {
    return {
      cwd: thread.cwd,
      hostId: threadHosts[thread.id] ?? primaryHostId,
      threadStatus: thread.status,
    };
  }
  const resolved = resolveNewSessionTarget({
    environments,
    primaryHostId,
    allProjects: projects,
    allThreads: threads,
    preferredHostId: targetHostId,
    preferredProjectId: targetId,
  });
  return { cwd: resolved.cwd, hostId: resolved.hostId, threadStatus: null };
}

function OpenInEditor({ cwd, hostId }: { cwd: string | null; hostId: string | null }) {
  const client = useQueryClient();
  const editors = useQuery({ queryKey: ["editors", hostId], queryFn: () => api.editors(hostId), staleTime: 60_000 });
  const available = (editors.data ?? []).filter((e) => e.available);
  const preferred = available.find((e) => e.preferred) ?? available[0];
  if (editors.isSuccess && !preferred) return null;
  if (cwd === null || !preferred) {
    return (
      <PanelRow disabled>
        <ExternalLink aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-foreground">Open in editor</span>
      </PanelRow>
    );
  }
  return (
    <div className="flex items-center gap-px">
      <div className="min-w-0 flex-1">
        <PanelRow title={preferred.label} onClick={() => void attempt(() => api.openEditor(cwd, undefined, hostId), "Could not open the editor")}>
          <ExternalLink aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-foreground">Open in {preferred.label}</span>
        </PanelRow>
      </div>
      {available.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Choose an editor" className="size-7 text-muted-foreground hover:text-foreground">
              <ChevronDown aria-hidden className="size-[13px]" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {available.map((editor) => (
              <DropdownMenuItem
                key={editor.id}
                onSelect={() => {
                  void attempt(() => api.openEditor(cwd, editor.id, hostId), "Could not open the editor").then(() =>
                    client.invalidateQueries({ queryKey: ["editors", hostId] }),
                  );
                }}
              >
                {editor.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function Actions() {
  const narrow = useNarrow();
  const { cwd, hostId, threadStatus } = useTargetFolder();
  const git = useGitStatus(cwd, threadStatus, hostId);
  const threadId = useSelection((s) => s.threadId);
  const terminalOpen = useTerminalOpen();
  const split = useShellLayout((s) => s.split);
  const [busy, setBusy] = useState<GitOp | null>(null);
  const [continuing, setContinuing] = useState(false);

  const dirty = (git.status?.files.length ?? 0) > 0;
  const isRepo = git.status !== null;
  // A branch with no upstream can still hold commits origin has never seen (`ahead` only counts against an
  // upstream), and the host publishes the branch on push, so it is not "nothing to push".
  const unpublished = isRepo && git.status?.branch != null && git.status?.upstream == null;
  const nothing = isRepo && !dirty && !unpublished && (git.status?.ahead ?? 0) === 0;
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
      async () =>
        !dirty
          ? api.push(folder, hostId)
          : api.commit(folder, await api.generateCommitMessage(folder, hostId), true, hostId),
      "Could not commit and push",
    );

  const continueFresh = async (id: string) => {
    setContinuing(true);
    try {
      await continueFreshThread(id);
    } finally {
      setContinuing(false);
    }
  };

  return (
    <Panel>
      <PanelLabel>Actions</PanelLabel>
      <div className="flex flex-col gap-2.5">
        {!narrow && (
          <PanelRows>
            <OpenInEditor cwd={cwd} hostId={hostId} />
            <ActionRow
              icon={FileCode}
              label="Editor mode"
              detail={formatShortcut(APP_SHORTCUTS.editor)}
              active={split?.kind === "editor"}
              disabled={cwd === null}
              onClick={() => useShellLayout.getState().toggleSplit({ kind: "editor" })}
            />
            <ActionRow
              icon={SquareTerminal}
              label="Terminal"
              detail={formatShortcut(APP_SHORTCUTS.terminal)}
              active={terminalOpen}
              onClick={toggleTerminal}
            />
            <ActionRow
              icon={FolderOpen}
              label="Open folder"
              disabled={cwd === null}
              onClick={() => cwd !== null && void attempt(() => api.revealFolder(cwd, hostId), "Could not open the folder")}
            />
          </PanelRows>
        )}
        <PanelRows>
          {showsGit && (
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
                detail={dirty ? `${git.status?.files.length} changed` : null}
                disabled={!isRepo || busy !== null || nothing}
                onClick={() => void commitAndPush(cwd)}
              />
              <ActionRow
                icon={ArrowDownToLine}
                label={busy === "pull" ? "Pulling…" : "Pull"}
                busy={busy === "pull"}
                detail={git.status?.behind ? `${git.status.behind} behind` : null}
                disabled={!isRepo || busy !== null}
                onClick={() => void run("pull", () => api.pull(cwd, hostId), "Could not pull")}
              />
            </>
          )}
          <ActionRow
            icon={GitPullRequest}
            label="GitHub"
            active={split?.kind === "github"}
            disabled={cwd === null}
            onClick={() => useShellLayout.getState().toggleSplit({ kind: "github", cwd })}
          />
        </PanelRows>
        {threadId !== null && <PanelRows>
          <ActionRow
            icon={Network}
            label="Architecture"
            active={split?.kind === "architecture"}
            disabled={cwd === null}
            onClick={() => useShellLayout.getState().toggleSplit({ kind: "architecture" })}
          />
          <ActionRow icon={Search} label="Find in session" detail={narrow ? null : formatShortcut(APP_SHORTCUTS.find)} onClick={() => useFind.getState().openFind()} />
          <ActionRow
            icon={CornerDownRight}
            label={continuing ? "Continuing in fresh session…" : "Continue in fresh session"}
            busy={continuing}
            onClick={() => void continueFresh(threadId)}
          />
        </PanelRows>}
      </div>
    </Panel>
  );
}

function SubagentStatusIcon({ phase }: { phase: SubagentItem["phase"] }) {
  switch (phase) {
    case "running": return <Spinner className="size-[12px] shrink-0 text-info" />;
    case "waiting": return <span aria-label="Needs input" className="block size-[7px] shrink-0 rounded-full bg-warning" />;
    case "done": return <Check aria-hidden className="size-[13px] shrink-0 text-success" />;
    case "limited": return <Gauge aria-hidden className="size-[13px] shrink-0 text-warning" />;
    case "failed": return <CircleAlert aria-hidden className="size-[13px] shrink-0 text-destructive" />;
    case "stopped": return <PauseCircle aria-hidden className="size-[13px] shrink-0 text-subtle-foreground" />;
  }
}

function SubagentRow({ item, active }: { item: SubagentItem; active: boolean }) {
  const running = item.phase === "running";
  return (
    <button
      type="button"
      onClick={() => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: item.threadId, toolCallId: item.toolCallId })}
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
        <span className={cn("min-w-0 truncate text-[13.5px] leading-[1.3] font-medium", running ? "text-foreground" : "text-muted-foreground")}>
          {item.title}
        </span>
        <span className={cn("min-w-0 truncate text-[12px] leading-[1.3]", running ? "text-muted-foreground shimmer" : "text-subtle-foreground")}>
          {item.currentStep}
        </span>
      </span>
      <span className="mt-1 flex size-[13px] shrink-0 items-center justify-center">
        <SubagentStatusIcon phase={item.phase} />
      </span>
    </button>
  );
}

function SubagentsCard() {
  const threadId = useSelection((s) => s.threadId);
  const threads = useAppStore((s) => s.threads);
  const details = useAppStore((s) => s.details);
  const split = useShellLayout((s) => s.split);
  const [doneOpen, setDoneOpen] = useState(false);
  const items = useMemo(() => subagentsForThread(threadId, threads, details), [threadId, threads, details]);
  if (items.length === 0) return null;

  const active = items.filter((item) => isSubagentActive(item.phase));
  const done = items.filter((item) => !isSubagentActive(item.phase));
  const isActive = (item: SubagentItem) =>
    split?.kind === "subagent" && split.threadId === item.threadId && (split.toolCallId ?? null) === item.toolCallId;

  return (
    <Panel>
      <PanelLabel>
        <span>Subagents</span>
        <span className="tabular-nums">{items.length}</span>
      </PanelLabel>
      {active.length > 0 && (
        <PanelRows>
          {active.map((item) => <SubagentRow key={item.key} item={item} active={isActive(item)} />)}
        </PanelRows>
      )}
      {done.length > 0 && (
        <Collapsible open={doneOpen} onOpenChange={setDoneOpen}>
          <CollapsibleTrigger className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-[12px] font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent">
            <span>Done</span>
            <span className="tabular-nums">{done.length}</span>
            <ChevronDown
              aria-hidden
              className={cn("ms-auto size-[13px] shrink-0 transition-transform", !doneOpen && "-rotate-90")}
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <PanelRows className="mt-0.5">
              {done.map((item) => <SubagentRow key={item.key} item={item} active={isActive(item)} />)}
            </PanelRows>
          </CollapsibleContent>
        </Collapsible>
      )}
    </Panel>
  );
}

function GithubItemIcon({ item }: { item: AttachedGithub }) {
  if (item.pull && item.state === "merged") return <GitMerge aria-hidden className="size-[14px] shrink-0 text-state-merged" />;
  const Icon = item.pull ? GitPullRequest : CircleDot;
  const tone =
    item.state === "open"
      ? "text-state-open"
      : item.state === "closed"
        ? item.pull ? "text-state-closed" : "text-state-merged"
        : "text-muted-foreground";
  return <Icon aria-hidden className={cn("size-[14px] shrink-0", tone)} />;
}

function AttachedGithubCard() {
  const threadId = useSelection((s) => s.threadId);
  const { cwd } = useTargetFolder();
  const attached = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.state?.attachedGithub));
  if (threadId === null || !attached?.length) return null;

  const openItem = (item: AttachedGithub) => {
    useShellLayout.getState().openSplit({ kind: "github", cwd, repo: item.repo, item: { pull: item.pull, number: item.number } });
  };

  const detach = (item: AttachedGithub) => {
    const rollback = patchThreadStateOptimistic(threadId, (cur) => ({
      ...cur,
      attachedGithub: (cur.attachedGithub ?? []).filter(
        (c) => !((c.repo ?? "").toLowerCase() === (item.repo ?? "").toLowerCase() && c.pull === item.pull && c.number === item.number),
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
          const suffix = item.state === "closed" ? " (closed)" : item.state === "merged" ? " (merged)" : "";
          return (
            <div key={`${item.repo ?? ""}:${item.pull ? "pr" : "issue"}:${item.number}`} className="group flex min-w-0 items-center gap-1 rounded-md transition-colors hover:bg-accent">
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
                      {suffix && <span className="text-subtle-foreground">{suffix}</span>}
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

function LinkedSessionsCard() {
  const threadId = useSelection((s) => s.threadId);
  const threads = useAppStore((s) => s.threads);
  const linkedIds = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.state?.linkedSessions));
  const items = useMemo(
    () => (linkedIds ?? []).flatMap((id) => {
      const target = threads[id];
      return target ? [target] : [];
    }),
    [linkedIds, threads],
  );
  if (threadId === null || items.length === 0) return null;

  const unlink = (targetId: string) => {
    const rollback = patchThreadStateOptimistic(threadId, (cur) => ({
      ...cur,
      linkedSessions: (cur.linkedSessions ?? []).filter((id) => id !== targetId),
    }));
    void api.unlinkSession(threadId, targetId).catch((cause: unknown) => {
      rollback?.();
      toast.error("Could not unlink session", { description: messageOf(cause) });
    });
  };

  return (
    <Panel>
      <PanelLabel>
        <span>Linked</span>
        <span className="tabular-nums">{items.length}</span>
      </PanelLabel>
      <PanelRows>
        {items.map((item) => (
          <div key={item.id} className="group flex min-w-0 items-center gap-1 rounded-md transition-colors hover:bg-accent">
            <button
              type="button"
              onClick={() => useSelection.getState().select(item.id)}
              title={item.title}
              className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 pl-2.5 text-left text-[13.5px] leading-[1.35] outline-none focus-visible:bg-accent"
            >
              <HarnessLogo harness={item.harness} size={14} className={cn("shrink-0", harnessColorClass(item.harness))} />
              <span className="min-w-0 flex-1 truncate text-foreground">
                {item.title}
                {item.closedAt !== null && <span className="ml-1 text-subtle-foreground">(closed)</span>}
              </span>
            </button>
            <button
              type="button"
              aria-label={`Unlink ${item.title}`}
              title={`Unlink ${item.title}`}
              onClick={() => unlink(item.id)}
              className="mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-sm text-subtle-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
            >
              <X aria-hidden className="size-[12.5px]" />
            </button>
          </div>
        ))}
      </PanelRows>
    </Panel>
  );
}

export function contextCaption(used: number, size: number): string {
  return `${Math.trunc(used / 1000)}k of ${Math.trunc(size / 1000)}k tokens`;
}

/** The model picker for the session's advisor: its own choice, else the Settings default, else Automatic. */
function useAdvisorPicker(threadId: string | null): PickerModel | null {
  const settings = useAppStore((s) => s.settings);
  const infos = useAppStore((s) => s.harnesses);
  const queryClient = useQueryClient();
  const key = ["advisor", threadId] as const;
  const session = useQuery({
    queryKey: key,
    enabled: threadId !== null,
    queryFn: () => callForSession<{ advisor: { harness: Harness; id: string } | null }>("intelligence.session", { id: threadId }),
  });
  if (threadId === null) return null;

  const nameOf = (model: { harness: Harness; id: string } | null) =>
    model === null
      ? null
      : (infos.find((info) => info.harness === model.harness)?.models.find((m) => m.id === model.id)?.name ?? model.id);
  const own = session.data?.advisor ?? null;
  const inherited = decodeModel(storedModel(settings, "advisor_model"));
  const chosen = own ?? inherited;
  const save = (model: { harness: Harness; id: string } | null) => {
    queryClient.setQueryData(key, { ...session.data, advisor: model });
    void callForSession("intelligence.advisor", { id: threadId, model }).catch((cause: unknown) => {
      toast.error("Could not set the advisor model", { description: messageOf(cause) });
      void queryClient.invalidateQueries({ queryKey: key });
    });
  };
  const isInherited = (choice: { harness: Harness; id: string }) =>
    inherited !== null && choice.harness === inherited.harness && choice.id === inherited.id;
  return {
    models: modelCatalog(infos),
    selected: { harness: chosen?.harness ?? null, model: chosen?.id ?? null },
    modelName: nameOf(chosen) ?? "Automatic",
    effortName: null,
    // Only a session choice the Settings default cannot explain needs a way back; the checked model says the rest.
    defaultOption:
      own === null || isInherited(own)
        ? null
        : {
            label: inherited === null ? "Automatic" : "Settings default",
            model: inherited === null ? null : { harness: inherited.harness, name: nameOf(inherited) ?? inherited.id },
            selected: false,
            onPick: () => save(null),
          },
    // Picking what Settings already runs leaves no override behind, so the list keeps one checked model.
    onPickModel: (choice) => save(isInherited(choice) ? null : { harness: choice.harness, id: choice.id }),
    thinking: null,
  };
}

function Status() {
  const threadId = useSelection((s) => s.threadId);
  const thread = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]));
  const settings = useAppStore((s) => s.settings);
  const advisor = useAdvisorPicker(threadId);
  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = compactThresholdK(settings);
  const context = thread?.context ?? null;
  if (!thread) return null;
  const caption = context === null
      ? "Measured after the first turn"
      : context.size > 0
        ? contextCaption(context.used, context.size)
        : `${formatTokens(context.used)} tokens`;
  const mark = autoCompact && context && context.size >= threshold * 1000 ? (threshold * 1000 / context.size) * 100 : null;

  return (
    <Panel>
      <div className="flex flex-col gap-1.5 px-2.5 py-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[12px] font-medium text-subtle-foreground">Context</span>
          {mark !== null && (
            <span className="shrink-0 text-[12px] text-subtle-foreground tabular-nums">compacts at {threshold}k</span>
          )}
        </div>
        {context === null ? <p className="text-[12px] text-muted-foreground">{caption}</p> : <MeterBar
          fraction={contextFraction(context)}
          detail={caption}
          tone={harnessMeterTone(thread.harness, "bg-primary")}
          mark={mark}
          title={mark === null ? caption : `${caption} · compacts at ${threshold}k`}
          className="w-full flex-none"
        />}
        {advisor !== null && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-subtle-foreground">Advisor</span>
            <ModelPicker picker={advisor} side="bottom" align="end" ariaLabel="Advisor model" className="min-w-0 max-w-[60%]" />
          </div>
        )}
      </div>
    </Panel>
  );
}

export function ContextPanelBody() {
  return (
    <div className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto pr-[var(--panel-gap)] pb-[var(--panel-gap)]">
      <Actions />
      <SubagentsCard />
      <LinkedSessionsCard />
      <AttachedGithubCard />
      <Status />
    </div>
  );
}
