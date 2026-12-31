import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { memo, useCallback, useState } from "react";

import { cn } from "@/lib/utils";
import type { GithubFile } from "@/protocol/GithubFile";
import type { GithubLine } from "@/protocol/GithubLine";
import { Button } from "@/ui/button";

import { checkTone, plural } from "../pane.logic";
import { CheckGlyph, Tag } from "../parts";
import { useOpenItem } from "./actions";
import { CommitRow, PathName } from "./Conversation";
import { checkCounts, mayWrite } from "./detail.logic";
import { WriteBox } from "./WriteBox";

/** What a pull request has beside its conversation: its commits, changed files and checks. */

const MAX_DIFF_LINES = 400;

const Note = ({ children }: { children: React.ReactNode }) => <p className="text-2sm text-subtle-foreground">{children}</p>;

export function Commits() {
  const { detail } = useOpenItem();
  const commits = detail.timeline.flatMap((entry) => (entry.type === "commit" ? [entry.commit] : []));
  return (
    <div className="flex flex-col gap-2.5">
      {commits.length === 0 && <Note>No commits loaded.</Note>}
      {commits.map((commit, i) => <CommitRow key={`${commit.short}-${i}`} commit={commit} detailed />)}
      {detail.next !== null && <Note>Load more in Conversation to see later commits.</Note>}
    </div>
  );
}

export function Checks() {
  const { detail, repo, busy, change, ask, openUrl } = useOpenItem();
  const { pr, item } = detail;
  if (pr === null) return null;
  if (pr.checks.length === 0) return <Note>No checks ran on the last commit.</Note>;
  const { failed } = checkCounts(pr.checks);
  // What needs attention first.
  const rank = { closed: 0, pending: 1 } as Partial<Record<string, number>>;
  const checks = [...pr.checks].sort((a, b) => (rank[checkTone(a.result)] ?? 2) - (rank[checkTone(b.result)] ?? 2));
  return (
    <div className="flex flex-col gap-2">
      {failed > 0 && (repo.info.canWrite || ask) ? (
        <div className="flex flex-wrap gap-1.5">
          {repo.info.canWrite && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void change({ type: "rerunChecks", head: pr.headOid })}>Run failed again</Button>
          )}
          {ask && item.state === "open" && <Button size="sm" variant="ghost" onClick={() => ask("checks")}>Fix with an agent</Button>}
        </div>
      ) : null}
      <ul className="-mx-2 flex flex-col">
        {checks.map((check, i) => (
          <li key={`${check.name}-${i}`}>
            <button type="button" disabled={check.url === ""} onClick={() => openUrl(check.url)}
              className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-2sm enabled:hover:bg-row-hover">
              <CheckGlyph tone={checkTone(check.result)} />
              <span className="min-w-0 flex-1 truncate">{check.name}</span>
              <span className="shrink-0 text-subtle-foreground">{check.result.toLowerCase().replaceAll("_", " ")}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Files() {
  const { detail, repo, openUrl } = useOpenItem();
  const { files, pr } = detail;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((path: string) => setOpen((now) => {
    const next = new Set(now);
    if (!next.delete(path)) next.add(path);
    return next;
  }), []);
  const url = `${repo.repo.url}/pull/${detail.item.number}/files`;
  const onOpenUrl = useCallback(() => openUrl(url), [openUrl, url]);
  if (files.length === 0) return <Note>{pr === null || pr.files === 0 ? "No files changed." : "GitHub did not hand over the changed files."}</Note>;
  // The host reads the first 300 of them.
  const total = Math.max(pr?.files ?? 0, files.length);
  return (
    <div className="flex flex-col gap-1">
      {total > files.length && (
        <Note>
          First {files.length} of {plural(total, "file")}.{" "}
          <button type="button" data-touch="off" onClick={() => openUrl(url)} className="text-foreground underline underline-offset-2">See the rest on GitHub</button>
        </Note>
      )}
      {files.map((file) => <FileDiff key={file.path} file={file} open={open.has(file.path)} onToggle={toggle} onOpenUrl={onOpenUrl} />)}
    </div>
  );
}

const FileDiff = memo(function FileDiff({ file, open, onToggle, onOpenUrl }: {
  file: GithubFile;
  open: boolean;
  onToggle: (path: string) => void;
  onOpenUrl: () => void;
}) {
  const [shownCount, setShownCount] = useState(MAX_DIFF_LINES);
  const shown = file.lines.slice(0, shownCount);
  const hidden = file.lines.length - shown.length;
  const nextLines = Math.min(MAX_DIFF_LINES, hidden);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className={cn("-mx-2 flex min-w-0 flex-col rounded-md", open && "bg-background")}>
      <button type="button" onClick={() => onToggle(file.path)} aria-expanded={open}
        className="flex min-h-8 w-full items-center gap-1.5 rounded-md px-2 text-left hover:bg-row-hover">
        <Chevron aria-hidden size={14} className="shrink-0 text-subtle-foreground" />
        <PathName path={file.path} />
        {file.status && file.status !== "modified" && <Tag>{file.status}</Tag>}
        <Delta additions={file.additions} deletions={file.deletions} />
      </button>
      {open &&
        (file.noPatch ? (
          <div className="flex items-center gap-2 px-3 pb-2">
            <Note>Too large, or not text.</Note>
            <Button size="xs" variant="ghost" onClick={onOpenUrl}>Open on GitHub<ExternalLink aria-hidden /></Button>
          </div>
        ) : (
          <div className="scroll-thumb @container overflow-x-auto pb-1.5 font-mono text-2sm leading-5">
            <div className="w-max min-w-full">
              {shown.map((line, i) => <DiffLine key={i} line={line} path={file.path} />)}
            </div>
            {hidden > 0 && (
              <Button variant="ghost" size="xs" onClick={() => setShownCount((count) => count + nextLines)} className="sticky left-2 mt-1 font-sans text-muted-foreground">
                Show {plural(nextLines, "more line")}
              </Button>
            )}
          </div>
        ))}
    </section>
  );
});

export function Delta({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 text-xs tabular-nums">
      <span className="text-state-open">+{additions}</span>
      <span className="text-state-closed">−{deletions}</span>
    </span>
  );
}

/** One line of a diff. Its number opens a comment on that line. */
const DiffLine = memo(function DiffLine({ line, path }: { line: GithubLine; path: string }) {
  const { detail, repo, change } = useOpenItem();
  const [writing, setWriting] = useState(false);
  if (line.kind === "hunk") return <div className="px-3 whitespace-pre text-subtle-foreground">{line.text}</div>;
  const old = line.kind === "del";
  const number = old ? line.old : line.new;
  const canComment = detail.pr !== null && number !== null && mayWrite(detail, repo);
  return (
    <>
      <div className={cn("flex whitespace-pre", line.kind === "add" ? "bg-diff-added" : old ? "bg-diff-removed" : "")}>
        <button type="button" data-touch="off" disabled={!canComment} aria-label={`Comment on line ${number}`} title="Comment on this line" onClick={() => setWriting(true)}
          className="w-11 shrink-0 pr-2 text-right text-subtle-foreground enabled:hover:bg-row-active enabled:hover:text-foreground">
          {number}
        </button>
        <span aria-hidden className="w-3.5 shrink-0 text-subtle-foreground">{line.kind === "add" ? "+" : old ? "−" : ""}</span>
        <span className="pr-3 select-text">{line.text || " "}</span>
      </div>
      {writing && detail.pr !== null && number !== null && (
        <WriteBox
          label={`Comment on line ${number}`}
          action="Comment"
          className="sticky left-0 w-[100cqw] p-2.5 font-sans"
          onSend={(body) => change({ type: "lineComment", path, line: number, old, body, head: detail.pr!.headOid })}
          onCancel={() => setWriting(false)}
        />
      )}
    </>
  );
});
