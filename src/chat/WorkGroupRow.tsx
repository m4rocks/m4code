import {
  Brain,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  LoaderCircle,
  PencilLine,
  Search,
  Terminal,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { useState } from "react";

import { ChatMarkdown } from "./ChatMarkdown";
import { thoughtPreview, toolAction, type TimelineRow, type WorkItem } from "./timeline.logic";
import { ToolCallRow } from "./ToolCallRow";
import { WorkLogList } from "./WorkLog";

/**
 * One work group: a summary line such as `Changed 2 files and ran 1 command`, with the calls and thoughts behind
 * it in a compact log. A group opens itself while it is the live one, and stays where the reader leaves it.
 */

function GroupIcon({ items }: { items: WorkItem[] }) {
  const calls = items.flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  const className = "size-3.5";
  if (calls.length === 0) return <Brain className={className} aria-hidden />;
  const actions = new Set(calls.map((call) => toolAction(call.kind)));
  if (actions.has("edit")) return <PencilLine className={className} aria-hidden />;
  if (actions.has("execute")) return <Terminal className={className} aria-hidden />;
  if (actions.has("read")) return <FileText className={className} aria-hidden />;
  if (actions.has("search")) return <Search className={className} aria-hidden />;
  if (actions.has("fetch")) return <Globe className={className} aria-hidden />;
  return <Wrench className={className} aria-hidden />;
}

/** A thought inside a group: one italic line until it is opened. */
function ThoughtRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const preview = thoughtPreview(text);
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? "Hide this thought" : "Show this thought"}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:outline-none"
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          <Brain className="size-3.5" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground italic">
          {open ? "Thought" : preview}
        </span>
        <span className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground">
          {open ? (
            <ChevronDown className="size-3" aria-hidden />
          ) : (
            <ChevronRight className="size-3" aria-hidden />
          )}
        </span>
      </button>
      {open ? (
        <div className="ms-6 border-l border-border/60 py-1 pl-2">
          <ChatMarkdown text={text} className="text-muted-foreground" />
        </div>
      ) : null}
    </div>
  );
}

export function WorkGroupRow({
  row,
  expanded,
  onToggle,
}: {
  row: Extract<TimelineRow, { kind: "work" }>;
  expanded: boolean;
  onToggle: () => void;
}) {
  // A single call with no thought reads as itself: a group header would only hide the one useful line.
  const only = row.items.length === 1 ? row.items[0] : null;
  if (only !== null && only.kind === "tool") {
    return (
      <div className="min-w-0">
        <ToolCallRow call={only.call} />
      </div>
    );
  }

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${row.summary}${row.failed ? ", a tool call failed" : ""}`}
        onClick={onToggle}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-sm transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:outline-none"
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          <GroupIcon items={row.items} />
        </span>
        <span
          className={
            row.failed
              ? "min-w-0 flex-1 truncate text-destructive"
              : "min-w-0 flex-1 truncate text-foreground/85"
          }
        >
          {row.summary}
        </span>
        {row.failed ? (
          <TriangleAlert className="size-3 shrink-0 text-destructive" aria-hidden />
        ) : null}
        {row.live ? (
          <LoaderCircle
            className="size-3 shrink-0 animate-spin text-muted-foreground"
            aria-hidden
          />
        ) : null}
        <span className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground">
          {expanded ? (
            <ChevronDown className="size-3" aria-hidden />
          ) : (
            <ChevronRight className="size-3" aria-hidden />
          )}
        </span>
      </button>
      {expanded ? (
        <div className="ms-2 border-l border-border/60 pl-1">
          <WorkLogList>
            {row.items.map((item) =>
              item.kind === "tool" ? (
                <ToolCallRow key={`tool-${item.index}`} call={item.call} />
              ) : (
                <ThoughtRow key={`thought-${item.index}`} text={item.text} />
              ),
            )}
          </WorkLogList>
        </div>
      ) : null}
    </div>
  );
}
