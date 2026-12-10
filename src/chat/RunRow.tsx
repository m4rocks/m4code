import { CircleCheck, CircleX } from "lucide-react";

import { cn } from "@/lib/utils";
import { Spinner } from "@/ui/spinner";

import { ToolCard } from "./ToolCard";
import { ThoughtBlock } from "./ThoughtBlock";
import {
  runPreview,
  runSummary,
  toolCallIsLive,
  type TimelineRow,
  type WorkItem,
} from "./timeline.logic";
import {
  TraceBadge,
  TraceChevron,
  TraceContent,
  TraceDescription,
  TraceLeading,
  TraceLine,
  TraceTitle,
} from "./Trace";

/**
 * A run of steps — thoughts and tool calls between two messages — folded into one line while closed, the way the old
 * app's chain of thought read: a status icon, what the run holds (`Explored: 5000 file reads`, `3 tool calls`), the
 * last step as a preview, a `{n} steps` badge, and a chevron. Opened, the steps sit under the rail, each on its own
 * line with its own toggle; a run of exactly one step is that step, with no header around it.
 */
export function RunRow({
  row,
  open,
  full,
  cwd,
  streaming,
  stepOpen,
  onToggle,
  onToggleStep,
  className,
}: {
  row: Extract<TimelineRow, { kind: "work" }>;
  open: boolean;
  /** Ctrl+O: every output line, unfolded. */
  full: boolean;
  cwd: string | null;
  /** The run ends the conversation while the turn still runs: its last thought is still being written. */
  streaming: boolean;
  stepOpen: (item: WorkItem) => boolean;
  onToggle: () => void;
  onToggleStep: (item: WorkItem) => void;
  className?: string;
}) {
  const only = row.items.length === 1 ? row.items[0] : null;
  if (only !== null && only.kind === "tool") {
    return (
      <ToolCard
        call={only.call}
        open={open}
        full={full}
        cwd={cwd}
        onToggle={onToggle}
        className={className}
      />
    );
  }
  if (only !== null && only.kind === "thought") {
    return (
      <ThoughtBlock
        text={only.text}
        open={open}
        streaming={streaming}
        onToggle={onToggle}
        className={className}
      />
    );
  }

  const calls = row.items.flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  const running = calls.some(toolCallIsLive);
  const failed = calls.some((call) => call.status === "Failed");
  const summary = runSummary(row.items);
  const preview = open ? "" : runPreview(row.items, cwd);
  const leading = running ? (
    <Spinner className="size-[13px] text-muted-foreground" />
  ) : failed ? (
    <CircleX className="size-[13.5px] text-destructive" aria-hidden />
  ) : (
    <CircleCheck
      className={cn("size-[13.5px]", open ? "text-muted-foreground" : "text-subtle-foreground")}
      aria-hidden
    />
  );

  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <TraceLine
        open={open}
        onToggle={onToggle}
        label={`${summary}, ${open ? "hide" : "show"} the steps`}
      >
        <TraceLeading>{leading}</TraceLeading>
        <TraceTitle
          withDescription={preview.length > 0}
          className={cn(
            running
              ? "font-medium text-busy"
              : failed
                ? "text-destructive"
                : open
                  ? "text-muted-foreground"
                  : "text-subtle-foreground",
          )}
        >
          {summary}
        </TraceTitle>
        {preview.length > 0 ? <TraceDescription>{preview}</TraceDescription> : null}
        {row.items.length > 1 ? <TraceBadge>{`${row.items.length} steps`}</TraceBadge> : null}
        <TraceChevron open={open} />
      </TraceLine>
      {open ? (
        <TraceContent>
          <div className="flex flex-col gap-[2px] py-[2px]">
            {row.items.map((item, index) =>
              item.kind === "tool" ? (
                <ToolCard
                  key={`tool-${item.index}`}
                  call={item.call}
                  open={stepOpen(item)}
                  full={full}
                  cwd={cwd}
                  onToggle={() => onToggleStep(item)}
                />
              ) : (
                <ThoughtBlock
                  key={`thought-${item.index}`}
                  text={item.text}
                  open={stepOpen(item)}
                  // Only the run's very last thought can still be growing: the ones before it were finished by a
                  // step that came after.
                  streaming={streaming && index === row.items.length - 1}
                  onToggle={() => onToggleStep(item)}
                />
              ),
            )}
          </div>
        </TraceContent>
      ) : null}
    </div>
  );
}
