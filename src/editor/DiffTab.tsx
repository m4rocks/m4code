import { FileDiff as PierreFileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import { parseDiffFromFile } from "@pierre/diffs";
import { ChevronDown, ChevronRight, Columns2, RefreshCw, Rows2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { FileDiff } from "@/protocol/FileDiff";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";

import type { EditorTab } from "./editorStore";
import {
  diffFileEntries,
  diffFileEntry,
  diffTotals,
  emptyDiffMessage,
  expandOnly,
  statusLetter,
  toggleCollapsed,
  type DiffFileEntry,
} from "./diff.logic";
import { basename, dirname, EDITOR_FONT, tabKey } from "./editor.logic";
import { useResolvedTheme } from "./useResolvedTheme";

type DiffKind = Extract<EditorTab, { kind: "diff" } | { kind: "checkpoint" }>;

type View = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; files: FileDiff[] };

/** Unified unless the reader asks for two columns; remembered across diff tabs for the session. */
let preferredStyle: "unified" | "split" = "unified";

const UNSAFE_CSS = `:host {
  --diffs-font-family: ${EDITOR_FONT};
  --diffs-font-size: 12px;
  --diffs-line-height: 19px;
}`;

function diffOptions(mode: "dark" | "light", style: "unified" | "split"): FileDiffOptions<undefined, undefined> {
  return {
    themeType: mode,
    theme: mode === "dark" ? "pierre-dark" : "pierre-light",
    diffStyle: style,
    overflow: "scroll",
    lineDiffType: "none",
    disableFileHeader: true,
    unsafeCSS: UNSAFE_CSS,
  };
}

function statusColor(entry: DiffFileEntry): string {
  switch (entry.status) {
    case "added":
      return "text-success";
    case "removed":
      return "text-destructive";
    case "renamed":
      return "text-info";
    case "binary":
      return "text-subtle-foreground";
    case "modified":
      return "text-warning";
  }
}

/** One file of a diff: a header that folds it, and the renderer's view of the change. */
function DiffFile({
  file,
  style,
  mode,
  collapsed,
  onToggle,
  onMountSection,
}: {
  file: FileDiff;
  style: "unified" | "split";
  mode: "dark" | "light";
  collapsed: boolean;
  onToggle: () => void;
  onMountSection: (node: HTMLDivElement | null) => void;
}) {
  const entry = diffFileEntry(file);
  const diff = entry.binary
    ? null
    : parseDiffFromFile(
        file.old === null ? null : { name: file.oldPath ?? file.path, contents: file.old },
        file.new === null ? null : { name: file.path, contents: file.new },
      );

  return (
    <div ref={onMountSection} className="border-b border-border/60">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs transition-colors hover:bg-row-hover"
      >
        {collapsed ? (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className={cn("shrink-0 font-mono", statusColor(entry))} aria-hidden>
          {statusLetter(entry.status)}
        </span>
        <span className="truncate font-mono text-foreground">{basename(entry.path)}</span>
        <span className="truncate font-mono text-subtle-foreground">{dirname(entry.path)}</span>
        {entry.status === "renamed" && entry.oldPath !== null && (
          <span className="truncate text-subtle-foreground">from {basename(entry.oldPath)}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono tabular-nums">
          {entry.binary ? (
            <span className="text-subtle-foreground">binary</span>
          ) : (
            <>
              <span className="text-success">+{entry.additions}</span>
              <span className="text-destructive">−{entry.deletions}</span>
            </>
          )}
        </span>
      </button>
      {!collapsed &&
        (diff === null ? (
          <p className="px-3 pb-2 text-xs text-subtle-foreground">Binary file, so there is nothing to compare.</p>
        ) : (
          <PierreFileDiff fileDiff={diff} options={diffOptions(mode, style)} />
        ))}
    </div>
  );
}

/**
 * A diff tab: the working tree, a file, or the changes one turn made. The host answers with whole files, which the
 * renderer turns into hunks; several files get a list beside them and every file folds on its own header.
 */
export function DiffTab({ tab }: { tab: DiffKind }) {
  const mode = useResolvedTheme();
  const [style, setStyle] = useState(preferredStyle);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const sections = useRef(new Map<string, HTMLDivElement>());

  // The answer is stamped with the request it belongs to, so a reload shows "loading" without setting state in an
  // effect and a late answer for the old request cannot paint over the new one.
  const key = `${tabKey(tab)}:${revision}`;
  const [answer, setAnswer] = useState<{ key: string; view: View } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const request =
      tab.kind === "diff" ? api.gitDiff(tab.cwd, tab.path, tab.staged) : api.checkpointDiff(tab.threadId, tab.ordinal);
    request
      .then((files) => {
        if (!cancelled) setAnswer({ key, view: { kind: "ready", files } });
      })
      .catch((error: unknown) => {
        if (!cancelled) setAnswer({ key, view: { kind: "error", message: String(error) } });
      });
    return () => {
      cancelled = true;
    };
  }, [tab, key]);

  const view: View = answer !== null && answer.key === key ? answer.view : { kind: "loading" };

  function chooseStyle(next: "unified" | "split"): void {
    preferredStyle = next;
    setStyle(next);
  }

  function reveal(path: string): void {
    setCollapsed((current) => expandOnly(current, path));
    sections.current.get(path)?.scrollIntoView({ block: "start" });
  }

  const entries = view.kind === "ready" ? diffFileEntries(view.files) : [];
  const totals = diffTotals(entries);
  const summary = view.kind === "ready" ? `${entries.length} ${entries.length === 1 ? "file" : "files"}` : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-panel-border px-2 text-xs text-muted-foreground">
        {view.kind === "ready" ? (
          <>
            <span className="truncate">{summary}</span>
            {entries.length > 0 && (
              <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                <span className="text-success">+{totals.additions}</span>
                <span className="text-destructive">−{totals.deletions}</span>
              </span>
            )}
          </>
        ) : (
          <span className="truncate">{view.kind === "loading" ? "Loading diff…" : "Cannot read the diff"}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Unified diff"
            aria-pressed={style === "unified"}
            className={cn("text-muted-foreground", style === "unified" && "text-foreground")}
            onClick={() => chooseStyle("unified")}
          >
            <Rows2 aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Split diff"
            aria-pressed={style === "split"}
            className={cn("text-muted-foreground", style === "split" && "text-foreground")}
            onClick={() => chooseStyle("split")}
          >
            <Columns2 aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Reload the diff"
            className="text-muted-foreground"
            onClick={() => setRevision((current) => current + 1)}
          >
            <RefreshCw aria-hidden />
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {entries.length > 1 && (
          <nav aria-label="Changed files" className="w-56 shrink-0 overflow-auto border-r border-panel-border py-1">
            {entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => reveal(entry.path)}
                className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs transition-colors hover:bg-row-hover"
              >
                <span className={cn("shrink-0 font-mono", statusColor(entry))} aria-hidden>
                  {statusLetter(entry.status)}
                </span>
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
            <p className="px-3 py-2 text-xs text-subtle-foreground">Reading the diff from the host…</p>
          )}
          {view.kind === "error" && <p className="px-3 py-2 text-xs text-destructive">{view.message}</p>}
          {view.kind === "ready" && view.files.length === 0 && (
            <p className="px-3 py-2 text-xs text-subtle-foreground">
              {emptyDiffMessage(tab.kind === "diff" && tab.staged === true)}
            </p>
          )}
          {view.kind === "ready" &&
            view.files.map((file) => (
              <DiffFile
                key={file.path}
                file={file}
                style={style}
                mode={mode}
                collapsed={collapsed.includes(file.path)}
                onToggle={() => setCollapsed((current) => toggleCollapsed(current, file.path))}
                onMountSection={(node) => {
                  if (node === null) sections.current.delete(file.path);
                  else sections.current.set(file.path, node);
                }}
              />
            ))}
        </div>
      </div>
    </div>
  );
}
