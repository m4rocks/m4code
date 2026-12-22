import { useQuery } from "@tanstack/react-query";
import { GitCompare } from "lucide-react";

import { dirname, basename } from "@/editor/editor.logic";
import { useEditor } from "@/editor/editorStore";
import { diffFileEntries, diffTotals, type DiffFileEntry } from "@/editor/tabs/diff.logic";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";

/** Past this many files the card names the first ones and leaves the rest to the review. */
const SHOWN = 5;

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 items-center gap-2 font-mono text-[12.5px] tabular-nums">
      {additions > 0 && <span className="text-success">+{additions}</span>}
      {deletions > 0 && <span className="text-destructive">−{deletions}</span>}
    </span>
  );
}

function FileLine({ entry, onOpen }: { entry: DiffFileEntry; onOpen: () => void }) {
  const folder = dirname(entry.path);
  return (
    <button
      type="button"
      data-touch="off"
      onClick={onOpen}
      title={entry.path}
      className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-[13px] outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
    >
      <span className="shrink-0 text-foreground">{basename(entry.path)}</span>
      <span className="min-w-0 flex-1 truncate text-subtle-foreground">{folder}</span>
      {entry.binary ? <span className="text-[12.5px] text-subtle-foreground">binary</span> : <Counts {...entry} />}
    </button>
  );
}

/**
 * What the last turn changed on disk, under its answer: the files with their line counts, each a way into the review
 * the editor pane shows. Draws nothing until the host has answered, and nothing for a turn that changed no file.
 */
export function TurnChanges({ threadId, ordinal }: { threadId: string; ordinal: number }) {
  const changes = useQuery({
    queryKey: ["turn-changes", threadId, ordinal],
    queryFn: async () => diffFileEntries(await api.checkpointDiff(threadId, ordinal)),
    staleTime: 30_000,
    retry: false,
  });
  const entries = changes.data ?? [];
  if (entries.length === 0) return null;
  const review = () => useEditor.getState().open({ kind: "checkpoint", threadId, ordinal });
  const rest = entries.length - SHOWN;
  return (
    <section aria-label="Files this turn changed" className="overflow-hidden rounded-[var(--panel-radius)] bg-card p-1.5">
      <div className="flex min-w-0 items-center gap-3 py-0.5 pr-1 pl-2.5">
        <h3 className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">
          {entries.length} {entries.length === 1 ? "file" : "files"} changed
        </h3>
        <Counts {...diffTotals(entries)} />
        <Button type="button" size="xs" variant="secondary" onClick={review}>
          <GitCompare aria-hidden />
          Review
        </Button>
      </div>
      {entries.slice(0, SHOWN).map((entry) => (
        <FileLine key={entry.path} entry={entry} onOpen={review} />
      ))}
      {rest > 0 && <p className="px-2.5 py-1 text-[12.5px] text-subtle-foreground">and {rest} more</p>}
    </section>
  );
}
