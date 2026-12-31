import { LoadingRows } from "@/ui/loading-rows";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  CircleAlert,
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
import { memo, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";

import { continueFreshThread, revealFolder } from "@/chat/actions";
import { useFind } from "@/chat/find/useFind";
import { HarnessLogo } from "@/components/HarnessLogo";
import { MeterBar } from "@/components/MeterBar";
import { basename } from "@/editor/editor.logic";
import { useEditor } from "@/editor/editorStore";
import { useNarrow } from "@/hooks/useMediaQuery";
import { messageOf } from "@/lib/errors";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { Entry } from "@/protocol/Entry";
import type { GitFile } from "@/protocol/GitFile";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useModelName } from "@/runtime/modelName";
import { patchThreadStateOptimistic, useAppStore } from "@/runtime/store";
import { resolveNewSessionTarget, useNewSessionTarget } from "@/sessions/newSession";
import { compactThresholdK, settingFlag } from "@/settings/settings.logic";
import { APP_SHORTCUTS, formatShortcut } from "@/shell/commands/keybindings";
import { useShellLayout } from "@/shell/layout";
import { toggleTerminal, useTerminalOpen } from "@/terminal/tabs.logic";
import { isSubagentActive, subagentsForThread, type SubagentItem } from "@/subagent/subagent.logic";
import { Button } from "@/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { useDrawer } from "@/ui/drawer";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Panel, PanelLabel, PanelRow, PanelRows } from "@/ui/panel";
import { Spinner } from "@/ui/spinner";

import { formatTokens } from "./format.logic";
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

interface TargetFolder {
  cwd: string | null;
  hostId: string | null;
  threadStatus: ThreadStatus | null;
}

/** The open session's folder, or the one a new session would start in. */
function useTargetFolder(): TargetFolder {
  const threadId = useSelection((s) => s.threadId);
  const targetId = useNewSessionTarget((s) => s.projectId);
  const targetHostId = useNewSessionTarget((s) => s.hostId);
  // Every event any session sends changes the store; only an answer that differs draws the panel again.
  return useAppStore(useShallow((s) => {
    const thread = threadId === null ? undefined : s.threads[threadId];
    if (thread) return { cwd: thread.cwd, hostId: s.threadHosts[thread.id] ?? s.primaryHostId, threadStatus: thread.status };
    const { cwd, hostId } = resolveNewSessionTarget({
      environments: s.environments,
      primaryHostId: s.primaryHostId,
      allProjects: s.projects,
      allThreads: s.threads,
      preferredHostId: targetHostId,
      preferredProjectId: targetId,
    });
    return { cwd, hostId, threadStatus: null };
  }));
}

const NO_FILES: GitFile[] = [];

/** Whether two path lists name the same paths, so a kept array can stand in for a recomputed one. */
function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path) => b.includes(path));
}

/**
 * This session's edited files, keeping the previous array while the path set is unchanged: most streamed
 * chunks append text, not edits, and a fresh array each chunk would defeat the memoized split below.
 */
function useStableEditedPaths(entries: readonly Entry[] | undefined, cwd: string): string[] {
  const next = useMemo(() => editedPaths(entries ?? [], cwd), [entries, cwd]);
  const [previous, setPrevious] = useState(next);
  if (!samePaths(previous, next)) setPrevious(next);
  return samePaths(previous, next) ? previous : next;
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
        "flex h-13 min-w-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md px-0.5 text-xs leading-none text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent",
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
  const drawer = useDrawer();
  const threadId = useSelection((s) => s.threadId);
  const terminalOpen = useTerminalOpen();
  const split = useShellLayout((s) => s.split);
  const [continuing, setContinuing] = useState(false);
  // The editors probe only lists entries under More, so it runs only once that menu has been opened (and
  // stays enabled afterwards, under its stale time, rather than probing on every panel mount).
  const [moreOpened, setMoreOpened] = useState(false);
  const client = useQueryClient();
  const editors = useQuery({ queryKey: ["editors", hostId], queryFn: () => api.editors(hostId), staleTime: 60_000, enabled: !narrow && moreOpened });
  const available = (editors.data ?? []).filter((e) => e.available);
  // VS Code stays offered even while the probe has no answer: the host refuses with a clear message when it is not installed.
  const offered: readonly { id: string; label: string }[] = [
    { id: "vscode", label: "VS Code" },
    ...available.filter((e) => e.id !== "vscode"),
  ];
  const toggle = useShellLayout.getState().toggleSplit;
  return (
    <Panel className="p-1.5">
      <div role="toolbar" aria-label="Tools" className="grid auto-cols-fr grid-flow-col gap-0.5">
        {!narrow && (
          <Tool icon={FileCode} label="Editor" shortcut={formatShortcut(APP_SHORTCUTS.editor)} active={split?.kind === "editor"}
            disabled={cwd === null} onClick={() => toggle({ kind: "editor" })} />
        )}
        <Tool icon={SquareTerminal} label="Terminal" shortcut={formatShortcut(APP_SHORTCUTS.terminal)} active={terminalOpen}
          onClick={() => {
            toggleTerminal();
            // A phone's terminal takes the conversation's place under the context sheet: opening it from the sheet
            // closes the sheet, the way a split pane does, so the shell is visible at once. `useDrawer` answers only
            // inside the phone's sheet, never in the docked column or the desktop overlay.
            if (!terminalOpen) drawer?.setOpen(false);
          }} />
        <Tool icon={GitPullRequest} label="GitHub" active={split?.kind === "github"} disabled={cwd === null} onClick={() => toggle({ kind: "github", cwd })} />
        <DropdownMenu onOpenChange={(open) => { if (open) setMoreOpened(true); }}>
          <DropdownMenuTrigger asChild>
            <Tool icon={Ellipsis} label="More" name="More tools" busy={continuing} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            {threadId !== null && (
              <>
                <DropdownMenuItem disabled={cwd === null} onSelect={() => toggle({ kind: "architecture" })}><Network aria-hidden />Architecture map</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => useFind.getState().openFind()}>
                  <Search aria-hidden />Find in session
                  {!narrow && <span className="ml-auto text-xs text-subtle-foreground">{formatShortcut(APP_SHORTCUTS.find)}</span>}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => {
                  setContinuing(true);
                  void continueFreshThread(threadId).finally(() => setContinuing(false));
                }}><CornerDownRight aria-hidden />Continue in fresh session</DropdownMenuItem>
              </>
            )}
            {!narrow && cwd !== null && (
              <>
                {offered.map((editor) => (
                  <DropdownMenuItem key={editor.id} onSelect={() => void attempt(() => api.openEditor(cwd, editor.id, hostId), "Could not open the editor").then(() =>
                    client.invalidateQueries({ queryKey: ["editors", hostId] }))}>
                    <ExternalLink aria-hidden />Open in {editor.label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem onSelect={() => void attempt(() => revealFolder(cwd, hostId), "Could not open the folder")}><FolderOpen aria-hidden />Open folder</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </Panel>
  );
}

/** Past this many files the card counts the rest; the review has them all. */
const SHOWN_FILES = 6;

/** The project's working tree: what is not committed yet, and what to do with it. */
function Changes({ cwd, hostId, threadStatus }: TargetFolder & { cwd: string }) {
  const git = useGitStatus(cwd, threadStatus, hostId);
  const [busy, setBusy] = useState<GitOp | null>(null);
  const threadId = useSelection((s) => s.threadId);
  const entries = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.entries));
  const edited = useStableEditedPaths(entries, cwd);
  const title = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]?.title));
  const [proposing, setProposing] = useState(false);
  const files = git.status?.files ?? NO_FILES;
  // Memoized (and above the early returns, as a hook must be): the split is over the same files and edit
  // paths on most renders, so it should not rebuild its two lists each time.
  const { own, others } = useMemo(() => splitChanges(files, edited, cwd), [files, edited, cwd]);
  const dirty = files.length > 0;
  const isRepo = git.status !== null;
  const ahead = git.status?.ahead ?? 0;
  const behind = git.status?.behind ?? 0;
  // A branch with no upstream can still hold commits origin has never seen (`ahead` only counts against an
  // upstream), and the host publishes the branch on push, so it is not "nothing to push".
  const unpublished = git.status?.branch != null && git.status.upstream === null;
  const nothing = isRepo && !dirty && !unpublished && ahead === 0;
  if (git.error !== null) return null;
  if (git.offline) {
    return (
      <Panel>
        <PanelLabel><span>Changes</span></PanelLabel>
        <p className="px-2.5 text-2sm text-muted-foreground">Device is offline</p>
      </Panel>
    );
  }
  if (git.loading) return <Panel><LoadingRows label="Reading changes…" /></Panel>;

  const run = async (op: GitOp, work: () => Promise<string>, failure: string) => {
    setBusy(op);
    await attempt(async () => toast.success(await work()), failure);
    setBusy(null);
    git.reload();
  };
  const review = () => useEditor.getState().open({ kind: "diff", cwd, hostId, threadId });
  // Another session, or the user, may be changing the same folder: this session's commit takes only its own files.
  const shared = own.length > 0 && others.length > 0;
  const paths = shared ? own.map((file) => file.path) : undefined;
  const rows = (list: typeof files, shown: number) => (
    <>
      {list.slice(0, shown).map((file) => (
        <PanelRow key={file.path} title={file.path} onClick={review}>
          <span className="min-w-0 truncate text-sm text-foreground">{basename(file.path)}</span>
          <span className="ml-auto flex shrink-0 gap-1.5 font-mono text-2sm tabular-nums">
            {file.added > 0 && <span className="text-success">+{file.added}</span>}
            {file.removed > 0 && <span className="text-destructive">−{file.removed}</span>}
          </span>
        </PanelRow>
      ))}
      {list.length > shown && <p className="px-2.5 text-xs text-subtle-foreground">and {list.length - shown} more</p>}
    </>
  );

  // Nothing here is this session's: say so in a line, with the review as the only way on, rather than offer a commit of
  // someone else's work. Keep the full panel when the branch still has commits to push, publish or pull.
  const otherOnly = threadId !== null && dirty && own.length === 0;
  if (otherOnly && !unpublished && ahead === 0 && behind === 0) {
    return (
      <Panel className="flex-row items-center gap-2 py-1.5">
        <span title="Changed in this folder by you or another session" className="min-w-0 flex-1 truncate px-2.5 text-2sm text-muted-foreground">
          {files.length} other {files.length === 1 ? "change" : "changes"} here
        </span>
        <Button type="button" size="compact" variant="ghost" onClick={review}>Review</Button>
      </Panel>
    );
  }
  const canCommit = dirty && !otherOnly;
  const branch = git.status?.branch ?? null;
  const proposable = nothing && branch !== null && !["main", "master", "trunk", "develop"].includes(branch);

  return (
    <Panel>
      <PanelLabel>
        <span className="shrink-0">{own.length > 0 ? "Changed in this session" : "Changes"}</span>
        {branch !== null && (
          <span className="flex min-w-0 items-center gap-1">
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{branch}</span>
          </span>
        )}
      </PanelLabel>
      {dirty ? (
        <PanelRows>
          {rows(own.length > 0 ? own : files, SHOWN_FILES)}
          {shared && (
            <Collapsible>
              <CollapsibleTrigger className="group flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-2sm text-muted-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent">
                <span className="min-w-0 flex-1 truncate">{others.length} from outside this session</span>
                <ChevronDown aria-hidden className="size-3.5 shrink-0 -rotate-90 transition-transform group-data-[state=open]:rotate-0" />
              </CollapsibleTrigger>
              <CollapsibleContent>{rows(others, SHOWN_FILES)}</CollapsibleContent>
            </Collapsible>
          )}
        </PanelRows>
      ) : (
        <p className="px-2.5 text-2sm text-muted-foreground">
          {!isRepo ? "Reading the working tree…" : unpublished ? "This branch is not on origin yet" : ahead > 0 ? `${ahead} ${ahead === 1 ? "commit" : "commits"} to push` : behind > 0 ? `${behind} ${behind === 1 ? "commit" : "commits"} behind origin` : proposable ? "Everything is pushed" : "Nothing to commit or push"}
        </p>
      )}
      {proposing && branch !== null && <CreatePullRequest cwd={cwd} hostId={hostId} branch={branch} threadId={threadId} title={title ?? ""} onClose={() => setProposing(false)} />}
      <div className="flex gap-1.5 px-1 pt-1 pb-0.5">
        {proposable ? (
          <Button type="button" size="compact" variant="secondary" className="flex-1" onClick={() => setProposing(true)}>Create pull request</Button>
        ) : (
        <>
        {dirty && (
          <Button type="button" size="compact" variant="secondary" className="flex-1" onClick={review}>
            Review
          </Button>
        )}
        <Button type="button" size="compact" variant="secondary" className="flex-1" disabled={!isRepo || busy !== null || nothing || (otherOnly && !unpublished && ahead === 0)}
          title={shared ? `Commits the ${own.length === 1 ? "file" : `${own.length} files`} this session changed` : undefined}
          onClick={() => void run("commit", async () => !canCommit ? api.push(cwd, hostId) : api.commit(cwd, await api.generateCommitMessage(cwd, hostId, paths), true, hostId, paths), canCommit ? "Could not commit and push" : "Could not push")}>
          {busy === "commit" ? <Spinner /> : null}
          {canCommit || nothing ? (busy === "commit" ? "Committing…" : "Commit & Push") : busy === "commit" ? "Pushing…" : unpublished ? "Publish branch" : "Push"}
        </Button>
        </>
        )}
        <Button type="button" size="icon-compact" variant="secondary" aria-label={busy === "pull" ? "Pulling…" : "Pull"} title={behind > 0 ? `Pull ${behind} from origin` : "Pull"}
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
    case "running": return <Spinner className="size-3 shrink-0 text-info" />;
    case "waiting": return <span aria-label="Needs input" className="block size-2 shrink-0 rounded-full bg-info" />;
    case "done": return <Check aria-hidden className="size-3.5 shrink-0 text-success" />;
    case "limited": return <Gauge aria-hidden className="size-3.5 shrink-0 text-warning" />;
    case "failed": return <CircleAlert aria-hidden className="size-3.5 shrink-0 text-destructive" />;
    case "stopped": return <PauseCircle aria-hidden className="size-3.5 shrink-0 text-subtle-foreground" />;
  }
}

const SubagentRow = memo(function SubagentRow({ item, active }: { item: SubagentItem; active: boolean }) {
  const running = item.phase === "running";
  const model = useModelName(item.toolCallId === null ? item.threadId : null, item.harness, item.model);
  // The model first: what it is doing can be cut short, which model is doing it cannot.
  const line = model === null ? item.currentStep : `${model} · ${item.currentStep}`;
  return (
    <button
      type="button"
      onClick={() => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: item.threadId, toolCallId: item.toolCallId })}
      title={`${item.title} — ${line}`}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
        active && "bg-row-active",
      )}
    >
      <span className="mt-0.5 shrink-0">
        <HarnessLogo harness={item.harness} size={14} className={harnessColorClass(item.harness)} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("min-w-0 truncate text-sm leading-[1.3] font-medium", running ? "text-foreground" : "text-muted-foreground")}>
          {item.title}
        </span>
        <span className={cn("min-w-0 truncate text-xs leading-[1.3]", running ? "text-muted-foreground" : "text-subtle-foreground")}>
          {line}
        </span>
      </span>
      <span className="mt-1 flex size-3.5 shrink-0 items-center justify-center">
        <SubagentStatusIcon phase={item.phase} />
      </span>
    </button>
  );
});

/** A section that lists things, with how many in its heading. */
function CountedPanel({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  return (
    <Panel>
      <PanelLabel>
        <span>{label}</span>
        <span className="tabular-nums">{count}</span>
      </PanelLabel>
      {children}
    </Panel>
  );
}

function SubagentsCard() {
  const threadId = useSelection((s) => s.threadId);
  // Only this thread and its children, shallow-compared: subscribing to every thread re-rendered (and
  // re-scanned) the card on any session's streaming update. The selector still walks the record to find
  // the children — there is no by-parent index — but the card itself only re-renders when one of its own
  // threads actually changes.
  const threads = useAppStore(useShallow((s) => {
    if (threadId === null) return {};
    const scoped: typeof s.threads = {};
    if (s.threads[threadId] !== undefined) scoped[threadId] = s.threads[threadId];
    for (const thread of Object.values(s.threads)) {
      if (thread.parentId === threadId && !thread.side) scoped[thread.id] = thread;
    }
    return scoped;
  }));
  // Subscribe only to this thread and its children's details so streaming in unrelated sessions does not re-render.
  const details = useAppStore(
    useShallow((s) => {
      if (threadId === null) return {};
      const scoped: typeof s.details = {};
      if (s.details[threadId] !== undefined) scoped[threadId] = s.details[threadId];
      for (const thread of Object.values(s.threads)) {
        if (thread.parentId === threadId && !thread.side && s.details[thread.id] !== undefined) {
          scoped[thread.id] = s.details[thread.id];
        }
      }
      return scoped;
    }),
  );
  const split = useShellLayout((s) => s.split);
  const [doneOpen, setDoneOpen] = useState(false);
  const items = useMemo(() => subagentsForThread(threadId, threads, details), [threadId, threads, details]);
  if (items.length === 0) return null;
  const active = items.filter((item) => isSubagentActive(item.phase));
  const done = items.filter((item) => !isSubagentActive(item.phase));
  const rows = (list: SubagentItem[]) =>
    list.map((item) => (
      <SubagentRow key={item.key} item={item}
        active={split?.kind === "subagent" && split.threadId === item.threadId && (split.toolCallId ?? null) === item.toolCallId} />
    ));

  return (
    <CountedPanel label="Subagents" count={items.length}>
      {active.length > 0 && <PanelRows>{rows(active)}</PanelRows>}
      {done.length > 0 && (
        <Collapsible open={doneOpen} onOpenChange={setDoneOpen}>
          <CollapsibleTrigger className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent">
            <span>Done</span>
            <span className="tabular-nums">{done.length}</span>
            <ChevronDown
              aria-hidden
              className={cn("ms-auto size-3.5 shrink-0 transition-transform", !doneOpen && "-rotate-90")}
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <PanelRows className="mt-0.5">{rows(done)}</PanelRows>
          </CollapsibleContent>
        </Collapsible>
      )}
    </CountedPanel>
  );
}

/** Something attached to the session: a press opens it, and the cross at its end takes it off. */
function AttachedRow({ title, onOpen, removeLabel, onRemove, children }: {
  title: string;
  onOpen: () => void;
  removeLabel: string;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <div className="group flex min-w-0 items-center gap-1 rounded-md transition-colors hover:bg-accent">
      <button
        type="button"
        onClick={onOpen}
        title={title}
        className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 pl-2.5 text-left text-sm leading-[1.35] outline-none focus-visible:bg-accent"
      >
        {children}
      </button>
      <button
        type="button"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={onRemove}
        className="mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-sm text-subtle-foreground opacity-0 transition-opacity pointer-coarse:opacity-100 hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

/** Takes something off the session at once, and puts it back if the host refuses. */
function takeOff(threadId: string, change: (state: ThreadState) => Partial<ThreadState>, work: Promise<unknown>, failure: string) {
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({ ...state, ...change(state) }));
  void work.catch((cause: unknown) => {
    rollback?.();
    toast.error(failure, { description: messageOf(cause) });
  });
}

function GithubItemIcon({ item }: { item: AttachedGithub }) {
  if (item.pull && item.state === "merged") return <GitMerge aria-hidden className="size-3.5 shrink-0 text-state-merged" />;
  const Icon = item.pull ? GitPullRequest : CircleDot;
  const tone =
    item.state === "open"
      ? "text-state-open"
      : item.state === "closed"
        ? item.pull ? "text-state-closed" : "text-state-merged"
        : "text-muted-foreground";
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />;
}

function AttachedGithubCard({ cwd }: { cwd: string | null }) {
  const threadId = useSelection((s) => s.threadId);
  const attached = useAppStore((s) => (threadId === null ? undefined : s.details[threadId]?.state?.attachedGithub));
  if (threadId === null || !attached?.length) return null;

  const keyOf = (item: AttachedGithub) => `${(item.repo ?? "").toLowerCase()}:${item.pull ? "pr" : "issue"}:${item.number}`;
  const detach = (item: AttachedGithub) =>
    takeOff(
      threadId,
      (state) => ({ attachedGithub: (state.attachedGithub ?? []).filter((other) => keyOf(other) !== keyOf(item)) }),
      api.detachGithub(threadId, item),
      "Could not detach GitHub item",
    );

  return (
    <CountedPanel label="GitHub" count={attached.length}>
      <PanelRows>
        {attached.map((item) => {
          const refLabel = `${item.repo ?? ""}#${item.number}`;
          const suffix = item.state === "closed" ? " (closed)" : item.state === "merged" ? " (merged)" : "";
          return (
            <AttachedRow
              key={keyOf(item)}
              title={item.title ? `${refLabel} ${item.title}${suffix}` : refLabel}
              onOpen={() =>
                useShellLayout.getState().openSplit({ kind: "github", cwd, repo: item.repo, item: { pull: item.pull, number: item.number } })
              }
              removeLabel={`Detach ${refLabel}`}
              onRemove={() => detach(item)}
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
            </AttachedRow>
          );
        })}
      </PanelRows>
    </CountedPanel>
  );
}

function LinkedSessionsCard() {
  const threadId = useSelection((s) => s.threadId);
  const items = useAppStore(useShallow((s) => {
    const linked = threadId === null ? undefined : s.details[threadId]?.state?.linkedSessions;
    return (linked ?? []).flatMap((id) => s.threads[id] ?? []);
  }));
  if (threadId === null || items.length === 0) return null;

  const unlink = (targetId: string) =>
    takeOff(
      threadId,
      (state) => ({ linkedSessions: (state.linkedSessions ?? []).filter((id) => id !== targetId) }),
      api.unlinkSession(threadId, targetId),
      "Could not unlink session",
    );

  return (
    <CountedPanel label="Linked" count={items.length}>
      <PanelRows>
        {items.map((item) => (
          <AttachedRow
            key={item.id}
            title={item.title}
            onOpen={() => useSelection.getState().select(item.id)}
            removeLabel={`Unlink ${item.title}`}
            onRemove={() => unlink(item.id)}
          >
            <HarnessLogo harness={item.harness} size={14} className={cn("shrink-0", harnessColorClass(item.harness))} />
            <span className="min-w-0 flex-1 truncate text-foreground">
              {item.title}
              {item.closedAt !== null && <span className="ml-1 text-subtle-foreground">(closed)</span>}
            </span>
          </AttachedRow>
        ))}
      </PanelRows>
    </CountedPanel>
  );
}

function contextCaption(used: number, size: number): string {
  return `${Math.trunc(used / 1000)}k of ${Math.trunc(size / 1000)}k tokens`;
}

function Status() {
  const threadId = useSelection((s) => s.threadId);
  const thread = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]));
  const settings = useAppStore((s) => s.settings);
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
      <PanelLabel>
        <span>Context</span>
        {mark !== null && <span className="tabular-nums">compacts at {threshold}k</span>}
      </PanelLabel>
      <div className="px-2.5 pb-1">
        {context === null ? <p className="text-xs text-subtle-foreground">{caption}</p> : <MeterBar
          fraction={contextFraction(context)}
          detail={caption}
          tone="bg-muted-foreground"
          mark={mark}
          title={mark === null ? caption : `${caption} · compacts at ${threshold}k`}
          className="w-full flex-none"
        />}
      </div>
    </Panel>
  );
}

export function ContextPanelBody() {
  const target = useTargetFolder();
  const { cwd } = target;
  return (
    <div className="scroll-thin flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-y-auto pl-[var(--panel-gap)] pointer-coarse:pr-[var(--panel-gap)] pb-[var(--panel-gap)]">
      <Tools cwd={cwd} hostId={target.hostId} />
      {cwd !== null && <Changes key={`${target.hostId}:${cwd}`} {...target} cwd={cwd} />}
      <SubagentsCard />
      <LinkedSessionsCard />
      <AttachedGithubCard cwd={cwd} />
      <Status />
    </div>
  );
}
