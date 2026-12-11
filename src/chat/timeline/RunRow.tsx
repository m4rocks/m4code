import { ListChecks, Telescope } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/ui/trace";

import { ToolCard } from "./ToolCard";
import { ThoughtBlock } from "./ThoughtBlock";
import {
  runIsExploration,
  runPreview,
  runSummary,
  toolCallIsLive,
  type TimelineRow,
  type WorkItem,
} from "./timeline.logic";

/**
 * A run of steps (thoughts and tool calls between two messages) folded into one trace line while closed, as shadcn's
 * AI Elements draw a chain of steps: an icon, what the run holds (`Explored: 5000 file reads`, `3 tool calls`),
 * shimmering while a step runs and red when one failed, the last step as a preview, how many steps, and the chevron.
 * Opened, the steps sit under the trace's rail, each on its own line with its own toggle; a run of exactly one step is
 * that step, with no line around it.
 */
export function RunRow({
  row,
  open,
  full,
  cwd,
  threadId,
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
  threadId?: string;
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
        threadId={threadId}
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
  const running = calls.some(toolCallIsLive) || streaming;
  const failed = calls.some((call) => call.status === "Failed");
  const summary = runSummary(row.items);
  const preview = open ? "" : runPreview(row.items, cwd);
  const Icon = runIsExploration(row.items) ? Telescope : ListChecks;

  return (
    <TraceCollapsible open={open} onOpenChange={onToggle} className={cn("py-1", className)}>
      <TraceCollapsibleTrigger aria-label={`${summary}, ${open ? "hide" : "show"} the steps`}>
        <TraceLine status={running ? "running" : failed ? "error" : undefined}>
          <TraceIcon>
            <Icon />
          </TraceIcon>
          <TraceTitle className="shrink-0">{summary}</TraceTitle>
          {preview.length > 0 ? (
            <TraceDescription className="min-w-0 shrink truncate">{preview}</TraceDescription>
          ) : null}
          <TraceDescription>{`${row.items.length} steps`}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="pl-3">
        <div className="flex flex-col gap-1">
          {row.items.map((item, index) =>
            item.kind === "tool" ? (
              <ToolCard
                key={`tool-${item.index}`}
                call={item.call}
                open={stepOpen(item)}
                full={full}
                cwd={cwd}
                threadId={threadId}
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
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
