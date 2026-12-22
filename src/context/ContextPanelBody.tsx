import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CornerDownRight,
  Ellipsis,
  ExternalLink,
  FileCode,
  FolderOpen,
  Gauge,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Network,
  PauseCircle,
  Search,
  X,
  type LucideIcon,
  SquareTerminal,
} from "lucide-react";
import { useMemo, useState, type ComponentProps } from "react";
import { toast } from "sonner";

import { continueFreshThread } from "@/chat/actions";
import { formatDuration } from "@/chat/timeline/status.logic";
import { useFind } from "@/chat/find/useFind";
import { HarnessLogo } from "@/components/HarnessLogo";
import { ModelPicker, modelCatalog, type PickerModel } from "@/components/ModelPicker";
import { MeterBar } from "@/components/MeterBar";
import { basename } from "@/editor/editor.logic";
import { useEditor } from "@/editor/editorStore";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { Harness } from "@/protocol/Harness";
import type { PlanItem } from "@/protocol/PlanItem";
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
import { latestChecks } from "./checks.logic";
import { CreatePullRequest } from "./CreatePullRequest";
import { editedPaths, splitChanges } from "./sessionFiles.logic";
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

/** One of the tools: an icon over a short word, with the full name and its shortcut on hover. */
function Tool({ icon: Icon, label, name = label, shortcut = null, busy = false, active = false, disabled = false, ...props }: {
  icon: LucideIcon;
  label: string;
  /** What it does in full, when the word under the icon is short for it. */
  name?: string;
  shortcut?: string | null;
  busy?: boolean;
  active?: boolean;
  disabled?: boolean;
} & Omit<ComponentProps<"button">, "name" | "type">) {
  return (
    <button
      {...props}
      type="button"
      data-touch="off"
      aria-label={name}
      aria-pressed={active || undefined}
      title={shortcut === null ? name : `${name} (${shortcut})`}
      disabled={disabled || busy}
      className={cn(
        "flex h-[52px] min-w-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md px-0.5 text-[12.5px] leading-none text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent",
        active && "bg-row-active text-foreground",
      )}
    >
      {busy ? <Spinner className="size-4" /> : <Icon aria-hidden className="size-4" />}
      <span className="max-w-full truncate">{label}</span>
    </button>
  );
}

/** What opens beside the conversation, in one row; what is used less is behind its last button. */
function Tools({ cwd, hostId }: { cwd: string | null; hostId: string | null }) {
  const narrow = useNarrow();
  const threadId = useSelection((s) => s.threadId);
  const terminalOpen = useTerminalOpen();
  const split = useShellLayout((s) => s.split);
  const [continuing, setContinuing] = useState(false);
  const client = useQueryClient();
  const editors = useQuery({ queryKey: ["editors", hostId], queryFn: () => api.editors(hostId), staleTime: 60_000, enabled: !narrow });
  const available = (editors.data ?? []).filter((e) => e.available);
  const toggle = useShellLayout.getState().toggleSplit;
  return (
    <Panel className="py-1.5">
      <div role="toolbar" aria-label="Tools" className="grid auto-cols-fr grid-flow-col gap-0.5">
        {!narrow && (
          <>
            <Tool icon={FileCode} label="Editor" shortcut={formatShortcut(APP_SHORTCUTS.editor)} active={split?.kind === "editor"}
              disabled={cwd === null} onClick={() => toggle({ kind: "editor" })} />
            <Tool icon={SquareTerminal} label="Terminal" shortcut={formatShortcut(APP_SHORTCUTS.terminal)} active={terminalOpen} onClick={toggleTerminal} />
          </>
        )}
        <Tool icon={GitPullRequest} label="GitHub" active={split?.kind === "github"} disabled={cwd === null} onClick={() => toggle({ kind: "github", cwd })} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Tool icon={Ellipsis} label="More" name="More tools" busy={continuing} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            {threadId !== null && (
              <>
                <DropdownMenuItem disabled={cwd === null} onSelect={() => toggle({ kind: "architecture" })}><Network aria-hidden />Architecture map</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => useFind.getState().openFind()}>
                  <Search aria-hidden />Find in session
                  {!narrow && <span className="ml-auto text-[12.5px] text-subtle-foreground">{formatShortcut(APP_SHORTCUTS.find)}</span>}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => {
                  setContinuing(true);
                  void continueFreshThread(threadId).finally(() => setContinuing(false));
                }}><CornerDownRight aria-hidden />Continue in fresh session</DropdownMenuItem>
              </>
            )}
            {!narrow && cwd !== null && (
              <>
                {available.map((editor) => (
                  <DropdownMenuItem key={editor.id} onSelect={() => void attempt(() => api.openEditor(cwd, editor.id, hostId), "Could not open the editor").then(() =>
                    client.invalidateQueries({ queryKey: ["editors", hostId] }))}>
                    <ExternalLink aria-hidden />Open in {editor.label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem onSelect={() => void attempt(() => api.revealFolder(cwd, hostId), "Could not open the folder")}><FolderOpen aria-hidden />Open folder</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </Panel>
  );
}

function PlanStep({ item }: { item: PlanItem }) {
  const done = item.status === "completed";
  const now = item.status === "in_progress";
  return (
    <li className={cn("flex min-w-0 items-start gap-2.5 px-2.5 py-1 text-[13.5px] leading-[1.4]", done ? "text-subtle-foreground" : now ? "font-medium text-foreground" : "text-muted-foreground")}>
      <span aria-label={done ? "Done" : now ? "In progress" : "To do"} role="img" className="mt-[2.5px] flex size-[14px] shrink-0 items-center justify-center">
        {done ? <CircleCheck aria-hidden className="size-[14px] text-success" /> : now ? <CircleDot aria-hidden className="size-[14px] text-info" /> : <Circle aria-hidden className="size-[14px] text-subtle-foreground" />}
      </span>
      <span className="min-w-0 wrap-anywhere">{item.text}</span>
    </li>
  );
}

/** The running turn's clock, on its own so its tick draws nothing else. */
function Elapsed({ since }: { since: number }) {
  return formatDuration(useNow(1000) - since);
}

/** What the session is at: the step it runs, then the plan the agent keeps. */
function Task() {
  const threadId = useSelection((s) => s.threadId);
  const thread = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]));
  const state = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.state));
  const plan = state?.plan ?? [];
  const startedAt = state?.turnStartedAt ?? null;
  const running = thread?.status === "working" || thread?.status === "starting";
  const waits = thread?.status === "needsYou";
  // What it waits for is asked in the conversation, so without a plan there is nothing to add here.
  if (thread === undefined || (plan.length === 0 && !running)) return null;
  const done = plan.filter((item) => item.status === "completed").length;
  return (
    <Panel>
      <PanelLabel>
        <span className={cn(waits && "text-info")}>{running ? "Working" : waits ? "Needs you" : "Plan"}</span>
        <span className="tabular-nums">{(running || waits) && startedAt !== null ? <Elapsed since={startedAt} /> : `${done} of ${plan.length} done`}</span>
      </PanelLabel>
      {running && thread.currentStep && (
        <p title={thread.currentStep} className={cn("line-clamp-3 px-2.5 text-[13.5px] leading-[1.4] wrap-anywhere text-foreground", plan.length > 0 && "mb-1 border-b border-panel-border pb-2")}>{thread.currentStep}</p>
      )}
      {plan.length > 0 && <ol aria-label="Plan" className="flex flex-col">{plan.map((item, at) => <PlanStep key={at} item={item} />)}</ol>}
      {!running && !waits && done > 0 && done < plan.length && (
        <Button type="button" size="xs" variant="secondary" className="mx-1 mt-1 mb-0.5 h-7" onClick={() =>
          void attempt(() => api.sendMessage({ threadId: thread.id, text: "Carry on with the rest of the plan.", attachments: [], steer: false }), "Could not send that")}>
          Carry on with {plan.length - done === 1 ? "the last step" : `the last ${plan.length - done} steps`}
        </Button>
      )}
    </Panel>
  );
}

/** How the checks the agent ran last came out, so a turn can be judged by more than its own summary. */
function Checks() {
  const threadId = useSelection((s) => s.threadId);
  const entries = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.entries));
  const checks = useMemo(() => latestChecks(entries ?? [], 4), [entries]);
  if (checks.length === 0) return null;
  const failed = checks.filter((check) => check.state === "failed").length;
  return (
    <Panel>
      <PanelLabel>
        <span>Checks</span>
        <span className={cn(failed > 0 && "text-destructive")}>
          {failed > 0 ? `${failed} failed` : checks.some((check) => check.state === "running") ? "Running" : checks.length === 1 ? "Passed" : "All passed"}
        </span>
      </PanelLabel>
      <ul className="flex flex-col">
        {checks.map(({ command, state }) => (
          <li key={command} title={command} className="flex min-w-0 items-center gap-2.5 px-2.5 py-1">
            {state === "running" ? <Spinner className="size-[14px] shrink-0 text-muted-foreground" />
              : state === "failed" ? <CircleAlert aria-label="Failed" className="size-[14px] shrink-0 text-destructive" />
              : <CircleCheck aria-label="Passed" className="size-[14px] shrink-0 text-success" />}
            <span className="min-w-0 truncate font-mono text-[13px] text-foreground">{command}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** Past this many files the card counts the rest; the review has them all. */
const SHOWN_FILES = 6;

/** The project's working tree: what is not committed yet, and what to do with it. */
function Changes({ cwd, hostId, threadStatus }: ReturnType<typeof useTargetFolder> & { cwd: string }) {
  const git = useGitStatus(cwd, threadStatus, hostId);
  const [busy, setBusy] = useState<GitOp | null>(null);
  const threadId = useSelection((s) => s.threadId);
  const entries = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.entries));
  const edited = useMemo(() => editedPaths(entries ?? [], cwd), [entries, cwd]);
  const title = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]?.title));
  const [proposing, setProposing] = useState(false);
  const files = git.status?.files ?? [];
  const dirty = files.length > 0;
  const isRepo = git.status !== null;
  const ahead = git.status?.ahead ?? 0;
  const behind = git.status?.behind ?? 0;
  // A branch with no upstream can still hold commits origin has never seen (`ahead` only counts against an
  // upstream), and the host publishes the branch on push, so it is not "nothing to push".
  const unpublished = isRepo && git.status?.branch != null && git.status?.upstream == null;
  const nothing = isRepo && !dirty && !unpublished && ahead === 0;
  if (git.error !== null) return null;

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
  const review = () => useEditor.getState().open({ kind: "diff", cwd });
  // Another session, or the user, may be changing the same folder: this session's commit takes only its own files.
  const { own, others } = splitChanges(files, edited, cwd);
  const shared = own.length > 0 && others.length > 0;
  const paths = shared ? own.map((file) => file.path) : undefined;
  const rows = (list: typeof files, shown: number) => (
    <>
      {list.slice(0, shown).map((file) => (
        <PanelRow key={file.path} title={file.path} onClick={review}>
          <span className="min-w-0 truncate text-[13.5px] text-foreground">{basename(file.path)}</span>
          <span className="ml-auto flex shrink-0 gap-1.5 font-mono text-[12.5px] tabular-nums">
            {file.added > 0 && <span className="text-success">+{file.added}</span>}
            {file.removed > 0 && <span className="text-destructive">−{file.removed}</span>}
          </span>
        </PanelRow>
      ))}
      {list.length > shown && <p className="px-2.5 text-[12.5px] text-subtle-foreground">and {list.length - shown} more</p>}
    </>
  );

  // Nothing here is this session's: say so in a line, with the review as the only way on, rather than offer a commit of
  // someone else's work.
  if (threadId !== null && dirty && own.length === 0) {
    return (
      <Panel className="flex-row items-center gap-2 py-1.5">
        <span title="Changed in this folder by you or another session" className="min-w-0 flex-1 truncate px-2.5 text-[13px] text-muted-foreground">
          {files.length} other {files.length === 1 ? "change" : "changes"} here
        </span>
        <Button type="button" size="xs" variant="ghost" className="h-7" onClick={review}>Review</Button>
      </Panel>
    );
  }
  const branch = git.status?.branch ?? null;
  const proposable = isRepo && !dirty && !unpublished && ahead === 0 && branch !== null && !["main", "master", "trunk", "develop"].includes(branch);

  return (
    <Panel>
      <PanelLabel>
        <span>{own.length > 0 ? "Changed in this session" : "Changes"}</span>
        {git.status?.branch != null && (
          <span className="flex min-w-0 items-center gap-1">
            <GitBranch aria-hidden className="size-[11px] shrink-0" />
            <span className="truncate">{git.status.branch}</span>
          </span>
        )}
      </PanelLabel>
      {dirty ? (
        <PanelRows>
          {rows(own.length > 0 ? own : files, SHOWN_FILES)}
          {shared && (
            <Collapsible>
              <CollapsibleTrigger className="group flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent">
                <span className="min-w-0 flex-1 truncate">{others.length} from outside this session</span>
                <ChevronDown aria-hidden className="size-[13px] shrink-0 -rotate-90 transition-transform group-data-[state=open]:rotate-0" />
              </CollapsibleTrigger>
              <CollapsibleContent>{rows(others, SHOWN_FILES)}</CollapsibleContent>
            </Collapsible>
          )}
        </PanelRows>
      ) : (
        <p className="px-2.5 text-[13px] text-muted-foreground">
          {!isRepo ? "Reading the working tree…" : unpublished ? "This branch is not on origin yet" : ahead > 0 ? `${ahead} ${ahead === 1 ? "commit" : "commits"} to push` : behind > 0 ? `${behind} ${behind === 1 ? "commit" : "commits"} behind origin` : proposable ? "Everything is pushed" : "Nothing to commit or push"}
        </p>
      )}
      {proposing && branch !== null && <CreatePullRequest cwd={cwd} hostId={hostId} branch={branch} threadId={threadId} title={title ?? ""} onClose={() => setProposing(false)} />}
      <div className="flex gap-1.5 px-1 pt-1 pb-0.5">
        {proposable ? (
          <Button type="button" size="xs" variant="secondary" className="h-7 flex-1" onClick={() => setProposing(true)}>Create pull request</Button>
        ) : (
        <>
        {dirty && (
          <Button type="button" size="xs" variant="secondary" className="h-7 flex-1" onClick={review}>
            Review
          </Button>
        )}
        <Button type="button" size="xs" variant="secondary" className="h-7 flex-1" disabled={!isRepo || busy !== null || nothing}
          title={shared ? `Commits the ${own.length === 1 ? "file" : `${own.length} files`} this session changed` : undefined}
          onClick={() => void run("commit", async () => !dirty ? api.push(cwd, hostId) : api.commit(cwd, await api.generateCommitMessage(cwd, hostId, paths), true, hostId, paths), dirty ? "Could not commit and push" : "Could not push")}>
          {busy === "commit" ? <Spinner /> : null}
          {dirty || nothing ? (busy === "commit" ? "Committing…" : "Commit & Push") : busy === "commit" ? "Pushing…" : unpublished ? "Publish branch" : "Push"}
        </Button>
        </>
        )}
        <Button type="button" size="xs" variant="secondary" className="h-7 px-2" aria-label={busy === "pull" ? "Pulling…" : "Pull"} title={behind > 0 ? `Pull ${behind} from origin` : "Pull"}
          disabled={!isRepo || busy !== null} onClick={() => void run("pull", () => api.pull(cwd, hostId), "Could not pull")}>
          {busy === "pull" ? <Spinner /> : <ArrowDownToLine aria-hidden />}
          {behind > 0 && <span className="tabular-nums">{behind}</span>}
        </Button>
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
        <span className={cn("min-w-0 truncate text-[12.5px] leading-[1.3]", running ? "text-muted-foreground shimmer" : "text-subtle-foreground")}>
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
          <CollapsibleTrigger className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent">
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
    <>
    <Panel>
      <div className="flex flex-col gap-1.5 px-2.5 py-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[12.5px] font-medium text-subtle-foreground">Context</span>
          {mark !== null && (
            <span className="shrink-0 text-[12.5px] text-subtle-foreground tabular-nums">compacts at {threshold}k</span>
          )}
        </div>
        {context === null ? <p className="text-[12.5px] text-muted-foreground">{caption}</p> : <MeterBar
          fraction={contextFraction(context)}
          detail={caption}
          tone="bg-muted-foreground"
          mark={mark}
          title={mark === null ? caption : `${caption} · compacts at ${threshold}k`}
          className="w-full flex-none"
        />}
      </div>
    </Panel>
    {advisor !== null && (
      <Panel className="py-1">
        <div className="flex items-center justify-between gap-2 px-2.5" title="The model this session's agent asks when it wants a second opinion">
          <span className="text-[13px] text-muted-foreground">Second opinion from</span>
          <ModelPicker picker={advisor} side="bottom" align="end" ariaLabel="Advisor model" className="min-w-0 max-w-[60%]" />
        </div>
      </Panel>
    )}
    </>
  );
}

export function ContextPanelBody() {
  const target = useTargetFolder();
  const { cwd } = target;
  return (
    <div className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto pr-[var(--panel-gap)] pb-[var(--panel-gap)]">
      <Tools cwd={cwd} hostId={target.hostId} />
      <Task />
      <Checks />
      {cwd !== null && <Changes key={`${target.hostId}:${cwd}`} {...target} cwd={cwd} />}
      <SubagentsCard />
      <LinkedSessionsCard />
      <AttachedGithubCard />
      <Status />
    </div>
  );
}
