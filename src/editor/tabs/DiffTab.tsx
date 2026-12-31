import { LoadingRows } from "@/ui/loading-rows";
import { FileDiff as PierreFileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import { parseDiffFromFile, registerCustomTheme, resolveTheme, type DiffLineAnnotation, type SelectedLineRange } from "@pierre/diffs";
import { ChevronDown, ChevronRight, Columns2, MessageSquareText, RefreshCw, Rows2, Undo2, WrapText, X } from "lucide-react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { notifyFailure } from "@/chat/actions";
import { editedPaths, splitChanges } from "@/context/sessionFiles.logic";
import { useGitStatus } from "@/context/useGitStatus";
import { useNarrow } from "@/hooks/useMediaQuery";
import type { FileDiff } from "@/protocol/FileDiff";
import { sameEndings } from "@/lib/lineEndings";
import { readStored, writeStored } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { api, hostForThread } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Segmented } from "@/ui/segmented";
import { Textarea } from "@/ui/textarea";

import { useEditor, type EditorTab } from "../editorStore";
import {
  diffCitation,
  diffFileEntries,
  diffTotals,
  emptyDiffMessage,
  toggleCollapsed,
  type DiffFileEntry,
} from "./diff.logic";
import { CommitBar } from "./CommitBar";
import { reviewMessage, useReviewComments, type ReviewComment, type Side } from "./comments.logic";
import { committedPaths, redo, undoFile, undoHunk, type PutFile } from "./review.logic";
import { basename, dirname, EDITOR_FONT, tabKey } from "../editor.logic";
import { useThemeMode } from "@/hooks/useThemeMode";

type DiffKind = Extract<EditorTab, { kind: "diff" } | { kind: "checkpoint" }>;

type View = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; files: FileDiff[] };

const NO_COMMENTS: ReviewComment[] = [];

const NO_FILES: FileDiff[] = [];

/** Whether two path lists name the same paths, so a kept array can stand in for a recomputed one. */
function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path) => b.includes(path));
}

/** Sends a review to its session: queued behind a turn that runs, and kept when the host refuses it. */
const sendingComments = new Set<string>();

async function sendReview(threadId: string, comments: readonly ReviewComment[], order: readonly string[]): Promise<void> {
  if (comments.some((comment) => sendingComments.has(comment.id))) return;
  for (const comment of comments) sendingComments.add(comment.id);
  try {
    const { queued } = await api.sendMessage({ threadId, text: reviewMessage(comments, order), attachments: [], steer: false });
    for (const comment of comments) useReviewComments.getState().remove(threadId, comment.id);
    toast.success(queued ? "Sent. The agent gets it after this turn." : "Sent to the agent");
  } catch (cause) {
    notifyFailure("Could not send the comments", cause);
  } finally {
    for (const comment of comments) sendingComments.delete(comment.id);
  }
}

/** Unified unless the reader asks for two columns; remembered across diff tabs for the session. */
let preferredStyle: "unified" | "split" = "unified";

/** Long diff lines wrap or scroll sideways; kept across tabs and runs. */
const WRAP_KEY = "m4code.diffWrap";

const UNSAFE_CSS = `:host {
  --diffs-font-family: ${EDITOR_FONT};
  --diffs-font-size: 13px;
  --diffs-line-height: 19px;
}`;

/** `pierre-dark` with its two dimmest greys lifted: comments and punctuation were too faint on an added line's green. */
const DARK_THEME = "m4code-diff-dark";
const LIFTED: Record<string, string> = { "#737373": "#a3a3a3", "#636363": "#949494" };
registerCustomTheme(DARK_THEME, async () => {
  const { textmate: base } = await resolveTheme("pierre-dark");
  if (base === undefined) throw new Error("pierre-dark has no TextMate rules to lift");
  const lift = (color: string | undefined) => (color === undefined ? undefined : (LIFTED[color.toLowerCase()] ?? color));
  return {
    ...base,
    name: DARK_THEME,
    settings: base.settings.map((rule) => ({ ...rule, settings: { ...rule.settings, foreground: lift(rule.settings.foreground) } })),
  };
});

function diffOptions(
  mode: "dark" | "light",
  style: "unified" | "split",
  wrap: boolean,
  onComment: ((range: SelectedLineRange) => void) | null,
): FileDiffOptions<Note, undefined> {
  return {
    // The renderer's own button beside the line under the pointer, dragged for a run of lines.
    enableGutterUtility: onComment !== null,
    ...(onComment === null ? {} : { onGutterUtilityClick: onComment }),
    themeType: mode,
    theme: mode === "dark" ? DARK_THEME : "pierre-light",
    diffStyle: style,
    overflow: wrap ? "wrap" : "scroll",
    lineDiffType: "none",
    disableFileHeader: true,
    unsafeCSS: UNSAFE_CSS,
  };
}

/** The one-letter mark before a path, the way git status does. */
const STATUS_MARK: Record<DiffFileEntry["status"], { letter: string; className: string }> = {
  added: { letter: "A", className: "text-success" },
  removed: { letter: "D", className: "text-destructive" },
  renamed: { letter: "R", className: "text-info" },
  binary: { letter: "B", className: "text-subtle-foreground" },
  modified: { letter: "M", className: "text-warning" },
};

function StatusMark({ status }: { status: DiffFileEntry["status"] }) {
  const { letter, className } = STATUS_MARK[status];
  return <span className={cn("shrink-0 font-mono", className)} aria-hidden>{letter}</span>;
}

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <>
      <span className="text-success">+{additions}</span>
      <span className="text-destructive">−{deletions}</span>
    </>
  );
}

/** What sits under a line of a diff: a run's way back, a comment written, or one being written. */
type Note = { kind: "revert"; hunk: number } | { kind: "comment"; comment: ReviewComment } | { kind: "draft" };

interface Draft {
  side: Side;
  line: number;
  quote: string;
}

/** A comment being written under its lines: added to the others of the review, or sent on its own. */
function CommentBox({ onAdd, onCancel }: { onAdd: (text: string, send: boolean) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const ready = text.trim() !== "";
  const box = useRef<HTMLTextAreaElement>(null);
  // The renderer opens this on pointer up, and the press then settles the focus back where it was.
  useEffect(() => {
    const timer = setTimeout(() => box.current?.focus());
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="m-2 flex max-w-[640px] flex-col gap-2 rounded-md bg-popover p-2.5 font-sans shadow-md">
      <Textarea
        ref={box}
        rows={2}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") onCancel();
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && ready) onAdd(text, false);
        }}
        aria-label="Comment"
        placeholder="What should change here?"
        className="min-h-14 resize-none text-sm md:text-sm"
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button type="button" size="compact" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="button" size="compact" variant="secondary" disabled={!ready} onClick={() => onAdd(text, true)}>Send now</Button>
        <Button type="button" size="compact" disabled={!ready} onClick={() => onAdd(text, false)}>Add to review</Button>
      </div>
    </div>
  );
}

/** One file of a diff: a header that folds it, and the renderer's view of the change. */
const DiffFile = memo(function DiffFile({
  file,
  entry,
  style,
  mode,
  wrap,
  collapsed,
  commentOn,
  ticked,
  committed,
  onTick,
  onRevert,
  onToggle,
  onMountSection,
}: {
  file: FileDiff;
  entry: DiffFileEntry;
  style: "unified" | "split";
  mode: "dark" | "light";
  wrap: boolean;
  collapsed: boolean;
  /** The session whose message box takes a comment on a line; none to comment to without one. */
  commentOn: string | null;
  /** Whether the next commit takes it; null for a file with nothing left to commit. */
  ticked: boolean | null;
  committed: boolean;
  onTick: (path: string) => void;
  /** Puts back the steps given, of this file; null while the file cannot be written. */
  onRevert: ((file: FileDiff, steps: PutFile[], what: string) => void) | null;
  onToggle: (path: string) => void;
  onMountSection: (path: string, node: HTMLDivElement | null) => void;
}) {
  // Parse hunks lazily only while expanded so folding a large file skips the diff parser entirely.
  const diff = useMemo(
    () => {
      if (collapsed || entry.binary) return null;
      const [before, after] = sameEndings(file.old, file.new);
      return parseDiffFromFile(
        before === null ? null : { name: file.oldPath ?? file.path, contents: before },
        after === null ? null : { name: file.path, contents: after },
      );
    },
    [collapsed, entry.binary, file.new, file.old, file.oldPath, file.path],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const comments = useReviewComments((state) => (commentOn === null ? undefined : state.byThread[commentOn]));
  const options = useMemo(
    () => diffOptions(mode, style, wrap, commentOn === null ? null : (range) =>
      setDraft({ side: range.side ?? "additions", line: Math.max(range.start, range.end), quote: diffCitation(file, range) })),
    [mode, style, wrap, commentOn, file],
  );
  const addComment = (text: string, send: boolean) => {
    if (commentOn === null || draft === null) return;
    const comment = { path: file.path, ...draft, text };
    const queued = useReviewComments.getState().add(commentOn, comment);
    if (send) void sendReview(commentOn, [queued], []);
    setDraft(null);
  };

  // Each run of changes can go back on its own; with only one, the file's own button says the same thing.
  const annotations = useMemo((): DiffLineAnnotation<Note>[] => {
    if (diff === null) return [];
    const notes: DiffLineAnnotation<Note>[] = onRevert === null || diff.hunks.length < 2 ? [] : diff.hunks.map((hunk, index) => ({
      ...(hunk.additionCount > 0
        ? { side: "additions" as const, lineNumber: hunk.additionStart + hunk.additionCount - 1 }
        : { side: "deletions" as const, lineNumber: hunk.deletionStart + hunk.deletionCount - 1 }),
      metadata: { kind: "revert", hunk: index },
    }));
    for (const comment of comments ?? [])
      if (comment.path === file.path) notes.push({ side: comment.side, lineNumber: comment.line, metadata: { kind: "comment", comment } });
    if (draft !== null) notes.push({ side: draft.side, lineNumber: draft.line, metadata: { kind: "draft" } });
    return notes;
  }, [diff, onRevert, comments, file.path, draft]);
  const sectionRef = useCallback((node: HTMLDivElement | null) => onMountSection(file.path, node), [file.path, onMountSection]);

  return (
    <div ref={sectionRef} className="mb-2 [contain-intrinsic-block-size:auto_240px] [content-visibility:auto]">
      <div className="flex w-full items-center gap-1 pr-2 pl-3 transition-colors hover:bg-row-hover">
      {ticked !== null && (
        <label className="inline-flex shrink-0 items-center justify-center max-md:size-(--touch-target) [@media(pointer:coarse)]:size-(--touch-target)">
          <Checkbox checked={ticked} onCheckedChange={() => onTick(file.path)} data-touch="off" aria-label={`Commit ${entry.path}`} title="Include in the commit" className="size-3.5 [&_svg]:size-3" />
        </label>
      )}
      <button
        type="button"
        onClick={() => onToggle(file.path)}
        aria-expanded={!collapsed}
        className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-2 text-left text-xs"
      >
        {collapsed ? (
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <StatusMark status={entry.status} />
        <span className="truncate font-mono text-foreground">{basename(entry.path)}</span>
        <span className="truncate font-mono text-subtle-foreground">{dirname(entry.path)}</span>
        {entry.status === "renamed" && entry.oldPath !== null && (
          <span className="truncate text-subtle-foreground">from {basename(entry.oldPath)}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono tabular-nums">
          {entry.binary ? (
            <span className="text-subtle-foreground">binary</span>
          ) : (
            <LineCounts {...entry} />
          )}
        </span>
      </button>
      {committed && <span className="shrink-0 pl-1 text-xs text-subtle-foreground">Committed</span>}
      {onRevert !== null && !entry.binary && (
        <Button type="button" size="xs" variant="ghost" data-touch="off" className="text-muted-foreground"
          title={`Put ${basename(entry.path)} back as it was before these changes`}
          onClick={() => onRevert(file, undoFile(file), basename(entry.path))}>
          <Undo2 aria-hidden />
          Revert
        </Button>
      )}
      </div>
      {!collapsed &&
        (diff === null ? (
          <p className="px-3 pb-2 text-xs text-subtle-foreground">This change cannot be verified as text. Use Git to review and commit it.</p>
        ) : (
          <PierreFileDiff<Note>
            fileDiff={diff}
            options={options}
            lineAnnotations={annotations}
            renderAnnotation={({ metadata: note }) => {
              if (note.kind === "draft") return <CommentBox onAdd={addComment} onCancel={() => setDraft(null)} />;
              if (note.kind === "comment") return (
                <div className="group/comment m-2 flex max-w-[640px] items-start gap-2 rounded-md border-l-2 border-info bg-popover py-2 pr-2 pl-3 font-sans">
                  <p className="min-w-0 flex-1 text-sm leading-5 whitespace-pre-wrap wrap-anywhere text-foreground">{note.comment.text}</p>
                  <Button type="button" size="icon-xs" variant="ghost" aria-label="Remove the comment" title="Remove the comment" className="size-5 text-muted-foreground"
                    onClick={() => commentOn !== null && useReviewComments.getState().remove(commentOn, note.comment.id)}>
                    <X aria-hidden />
                  </Button>
                </div>
              );
              return (
                <div className="flex justify-end px-2 py-0.5 font-sans">
                  <Button type="button" size="xs" variant="ghost" data-touch="off" className="text-muted-foreground"
                    onClick={() => onRevert?.(file, undoHunk(file, diff.hunks[note.hunk]!), "this change")}>
                    <Undo2 aria-hidden />
                    Revert this change
                  </Button>
                </div>
              );
            }}
          />
        ))}
    </div>
  );
});

/**
 * A diff tab: the working tree, a file, or the changes one turn made. The host answers with whole files, which the
 * renderer turns into hunks; several files get a list beside them and every file folds on its own header.
 */
export function DiffTab({ tab }: { tab: DiffKind }) {
  const mode = useThemeMode();
  const narrow = useNarrow();
  const commentOn = tab.threadId;
  const [choice, setChoice] = useState(preferredStyle);
  // A phone never gets two narrow columns side by side: unified while narrow, whatever was chosen on desktop.
  const style = narrow ? "unified" : choice;
  const [wrap, setWrap] = useState(() => readStored(WRAP_KEY) === "1");
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const sections = useRef(new Map<string, HTMLDivElement>());

  // Where the files are: the turn's own session, or the folder the diff was taken in.
  const thread = useAppStore((state) => (tab.kind === "checkpoint" ? state.threads[tab.threadId] : undefined));
  const cwd = tab.kind === "checkpoint" ? (thread?.cwd ?? null) : tab.cwd;
  const hostId = tab.kind === "checkpoint" ? hostForThread(tab.threadId) : tab.hostId;
  const git = useGitStatus(cwd, thread?.status ?? null, hostId);
  // The files the reader ticked or unticked, against what they start as.
  const [flipped, setFlipped] = useState<string[]>([]);
  const tick = useCallback((path: string) => setFlipped((current) => toggleCollapsed(current, path)), []);
  const sessionEntries = useAppStore((state) => (tab.kind === "diff" && commentOn !== null ? state.details[commentOn]?.entries : undefined));
  const editedNext = useMemo(() => editedPaths(sessionEntries ?? [], cwd ?? ""), [sessionEntries, cwd]);
  // Most streamed chunks append text, not edits: keep the previous array while the path set is unchanged, so
  // the split below (memoized on it) does not recompute on every chunk.
  const [edited, setEdited] = useState(editedNext);
  if (!samePaths(edited, editedNext)) setEdited(editedNext);
  const stableEdited = samePaths(edited, editedNext) ? edited : editedNext;

  const id = tabKey(tab);
  // The answer is stamped with the request it belongs to, so a reload shows "loading" without setting state in an
  // effect and a late answer for the old request cannot paint over the new one.
  const key = `${id}:${revision}`;
  const [answer, setAnswer] = useState<{ key: string; tab: DiffKind; view: View } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const request =
      tab.kind === "diff" ? api.gitDiff(tab.cwd, tab.path, tab.staged, tab.hostId, !tab.staged) : api.checkpointDiff(tab.threadId, tab.ordinal);
    request
      .then((files) => {
        if (!cancelled) setAnswer({ key, tab, view: { kind: "ready", files } });
      })
      .catch((error: unknown) => {
        if (!cancelled) setAnswer({ key, tab, view: { kind: "error", message: String(error) } });
      });
    return () => {
      cancelled = true;
    };
  }, [tab, id, key]);

  const view: View = answer !== null && answer.tab === tab && answer.key === key ? answer.view : { kind: "loading" };

  const { reload } = git;
  // `reload` is a fresh closure on every git-status render; reading it through a ref keeps `refresh` (and so
  // `revert` and every `DiffFile`'s revert button) stable instead of new on each render.
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });
  const refresh = useCallback(() => {
    setRevision((current) => current + 1);
    reloadRef.current();
  }, []);
  const revert = useCallback(async (file: FileDiff, steps: PutFile[], what: string) => {
    if (cwd === null) return;
    const put = async (list: PutFile[]) => {
      try {
        for (const step of list) await api.putFile(cwd, step.path, step.expected, step.text, hostId);
      } finally {
        refresh();
      }
    };
    try {
      await put(steps);
      toast.success(`Reverted ${what}`, {
        description: file.path,
        action: { label: "Undo", onClick: () => void put(redo(steps)).catch((cause: unknown) => notifyFailure("Could not undo", cause)) },
      });
    } catch (cause) {
      notifyFailure(`Could not revert ${what}`, cause);
    }
  }, [cwd, hostId, refresh]);
  const revertFile = useCallback((file: FileDiff, steps: PutFile[], what: string) => {
    void revert(file, steps, what);
  }, [revert]);
  const toggleFile = useCallback((path: string) => {
    setCollapsed((current) => toggleCollapsed(current, path));
  }, []);
  const mountSection = useCallback((path: string, node: HTMLDivElement | null) => {
    if (node === null) sections.current.delete(path);
    else sections.current.set(path, node);
  }, []);

  function chooseStyle(next: "unified" | "split"): void {
    preferredStyle = next;
    setChoice(next);
  }

  function toggleWrap(): void {
    const next = !wrap;
    setWrap(next);
    writeStored(WRAP_KEY, next ? "1" : null);
  }

  function reveal(path: string): void {
    setCollapsed((current) => current.filter((entry) => entry !== path));
    // Scroll after the uncollapsed section has been laid out, so it lands at its header rather than its old height.
    requestAnimationFrame(() => sections.current.get(path)?.scrollIntoView({ block: "start" }));
  }

  // In a folder others change too, this session's files come first and are the ones a commit starts with.
  // Memoized: `diffFileEntries` runs a Myers pass per file, so it must not rerun on unrelated renders
  // (a folded file, a hovered control) — only when the files themselves change.
  const readyFiles = view.kind === "ready" ? view.files : NO_FILES;
  const { own, others } = useMemo(() => splitChanges(readyFiles, stableEdited, cwd ?? ""), [readyFiles, stableEdited, cwd]);
  const shared = own.length > 0 && others.length > 0;
  const files = useMemo(() => (shared ? [...own, ...others] : readyFiles), [shared, own, others, readyFiles]);
  const tickedFor = useCallback(
    (path: string) => (shared && others.some((file) => file.path === path)) === flipped.includes(path),
    [shared, others, flipped],
  );
  const entries = useMemo(() => diffFileEntries(files), [files]);
  const totals = useMemo(() => diffTotals(entries), [entries]);
  const written = useReviewComments((state) => (commentOn === null ? undefined : state.byThread[commentOn])) ?? NO_COMMENTS;
  // A turn's files stay in its diff once they are committed; only what git still calls changed can be committed.
  const status = git.status;
  const changed = useMemo(() => new Set(status?.files.map((file) => file.path)), [status]);
  const open = useMemo(() => entries.filter((entry) => !entry.binary && changed.has(entry.path)), [entries, changed]);
  const chosen = useMemo(
    () => files.filter((file) => !file.binary && changed.has(file.path) && tickedFor(file.path)),
    [files, changed, tickedFor],
  );
  const chosenPaths = useMemo(() => committedPaths(chosen), [chosen]);
  const summary = view.kind === "ready" ? `${entries.length} ${entries.length === 1 ? "file" : "files"}` : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 bg-card-header px-3 text-2sm text-muted-foreground">
        {view.kind === "ready" ? (
          <>
            <span className="shrink-0">{summary}</span>
            {entries.length > 0 && (
              <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                <LineCounts {...totals} />
              </span>
            )}
          </>
        ) : (
          <span className="truncate">{view.kind === "loading" ? "Loading diff…" : "Cannot read the diff"}</span>
        )}
        {commentOn !== null && entries.length > 0 && (
          <span className="min-w-0 truncate text-subtle-foreground max-md:hidden">Click + beside a line to comment</span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Segmented
            role="radiogroup"
            label="Diff layout"
            className="mr-1 max-md:hidden"
            value={style}
            onPick={chooseStyle}
            options={[
              { id: "unified", label: <><Rows2 aria-hidden /> Unified</> },
              { id: "split", label: <><Columns2 aria-hidden /> Split</> },
            ]}
          />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Wrap long lines"
            aria-pressed={wrap}
            title="Wrap long lines"
            className="text-muted-foreground"
            onClick={toggleWrap}
          >
            <WrapText aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Reload the diff"
            className="text-muted-foreground"
            onClick={refresh}
          >
            <RefreshCw aria-hidden />
          </Button>
        </div>
      </div>

      {/* Beside a narrow diff the list would leave no room for the lines; each file still folds on its own header. */}
      <div className="@container flex min-h-0 flex-1">
        {entries.length > 1 && (
          <nav aria-label="Changed files" className="hidden w-56 shrink-0 overflow-auto @4xl:block bg-card-header/60 py-1">
            {entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => reveal(entry.path)}
                className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs transition-colors hover:bg-row-hover"
              >
                <StatusMark status={entry.status} />
                <span className="truncate font-mono text-foreground">{basename(entry.path)}</span>
                <span className="truncate text-subtle-foreground">{dirname(entry.path)}</span>
                {!entry.binary && (
                  <span className="ml-auto shrink-0 font-mono text-subtle-foreground tabular-nums">
                    +{entry.additions} −{entry.deletions}
                  </span>
                )}
              </button>
            ))}
          </nav>
        )}

        <div className="min-h-0 flex-1 overflow-auto">
          {view.kind === "loading" && (
            <LoadingRows label="Reading the diff…" rows={8} />
          )}
          {view.kind === "error" && <p className="px-3 py-2 text-xs text-destructive">{view.message}</p>}
          {view.kind === "ready" && view.files.length === 0 && (
            <p className="px-3 py-2 text-xs text-subtle-foreground">
              {emptyDiffMessage(tab.kind === "diff" && tab.staged === true)}
            </p>
          )}
          {view.kind === "ready" &&
            files.map((file, index) => (
              <Fragment key={file.path}>
              {shared && index === own.length && (
                <p className="px-3 pt-3 pb-1.5 text-2sm text-muted-foreground">Changed outside this session</p>
              )}
              <DiffFile
                file={file}
                entry={entries[index]!}
                style={style}
                mode={mode}
                wrap={wrap}
                collapsed={collapsed.includes(file.path)}
                commentOn={commentOn}
                ticked={tab.kind === "checkpoint" || file.binary || git.status === null || !changed.has(file.path) ? null : tickedFor(file.path)}
                committed={git.status !== null && !changed.has(file.path)}
                onTick={tick}
                onRevert={cwd === null ? null : revertFile}
                onToggle={toggleFile}
                onMountSection={mountSection}
              />
              </Fragment>
            ))}
        </div>
      </div>
      {commentOn !== null && written.length > 0 && (
        <div role="status" className="flex shrink-0 items-center gap-2 border-t border-panel-border bg-info/10 px-3 py-2 text-2sm">
          <MessageSquareText aria-hidden className="size-3.5 shrink-0 text-info" />
          <span className="min-w-0 flex-1 truncate text-foreground">{written.length} {written.length === 1 ? "comment" : "comments"} for the agent</span>
          <Button type="button" size="compact" variant="ghost" className="text-muted-foreground" onClick={() => useReviewComments.getState().clear(commentOn)}>Discard</Button>
          <Button type="button" size="compact" onClick={() => void sendReview(commentOn, written, files.map((file) => file.path))}>
            Send {written.length === 1 ? "comment" : `${written.length} comments`}
          </Button>
        </div>
      )}
      {cwd !== null && tab.kind === "checkpoint" && open.length > 0 && (
        <div className="flex shrink-0 justify-end border-t border-panel-border p-2">
          <Button type="button" size="compact" variant="secondary"
            onClick={() => useEditor.getState().open({ kind: "diff", cwd, hostId, threadId: tab.threadId })}>
            Review current changes to commit
          </Button>
        </div>
      )}
      {cwd !== null && tab.kind === "diff" && (
        // Keep the bar mounted while there is nothing to commit, so a typed message survives an empty diff or a
        // folder outside a repository and comes back when there is something to commit again.
        <div className={cn("shrink-0", open.length === 0 && "hidden")}>
          <CommitBar cwd={cwd} hostId={hostId} branch={git.status?.branch ?? null} paths={chosenPaths} reviewed={chosen}
            count={chosen.length} of={open.length} quiet={written.length > 0} onDone={refresh} />
        </div>
      )}
    </div>
  );
}
