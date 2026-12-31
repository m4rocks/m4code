import { Brain, CircleAlert, CircleCheck, FileText, Gauge } from "lucide-react";
import { memo } from "react";
import { shallow } from "zustand/shallow";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/ui/trace";

import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { renderedPreview } from "../markdown/markdown.logic";
import {
  explorationSummary,
  failedSteps,
  groupExpandedSteps,
  noticeSummary,
  stepExpandKey,
  workSummary,
  type ToolStep,
} from "./activity.logic";
import type { ActivityBlockData, ActivityStep } from "./fold.logic";
import { NoticeStepRow, NoticeSummaryLine } from "./NoticeStep";
import { formatDuration } from "./status.logic";
import { ToolCard } from "./ToolCard";

/**
 * The tools and thoughts between two rows of the conversation as one line, on AI Elements' trace (their chain of
 * thought): `Ran 3 commands, edited 2 files`, muted, with the run's time on its last one (`Worked for 1m 3s`), and every
 * step under it when opened. What is going on right now is the status's to say (`TimelineStatus.tsx`).
 */

/** Keeps the header of an expanded work line at the top while its steps scroll under it. */
export const STICKY_WORK_HEADER = "sticky top-0 z-10 -mx-2 bg-background px-2 py-1";

const ThoughtStep = memo(function ThoughtStep({ text, open, streaming, onToggle }: { text: string; open: boolean; streaming: boolean; onToggle: () => void }) {
  const line = (
    <TraceLine status={streaming ? "running" : undefined}>
      <TraceIcon>
        <Brain />
      </TraceIcon>
      <TraceTitle>{streaming ? "Thinking" : "Thought"}</TraceTitle>
      {open || streaming ? null : <TraceDescription className="min-w-0 shrink truncate">{renderedPreview(text)}</TraceDescription>}
    </TraceLine>
  );
  if (text.trim().length === 0) return <div className="py-1">{line}</div>;
  return (
    <TraceCollapsible open={open || streaming} onOpenChange={onToggle} className="py-1">
      <TraceCollapsibleTrigger className="min-w-0">{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <ChatMarkdown text={text} className="text-2sm text-muted-foreground" />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}, (before, after) => before.text === after.text && before.open === after.open && before.streaming === after.streaming);

interface ActivityBlockProps {
  block: ActivityBlockData;
  cwd: string | null;
  threadId: string;
  /** Shown in a subagent pane, which opens no pane of its own. */
  readOnly: boolean;
  harness?: Harness;
  stepOpen: (key: string) => boolean;
  /** Opens or closes the block or one of its steps, by its key. */
  onToggle: (key: string) => void;
}

// The blocks are built anew with every entry, so they are compared by what they hold.
const sameBlock = ({ block: before, ...prev }: ActivityBlockProps, { block: after, ...next }: ActivityBlockProps) => {
  const { steps: old, ...was } = before;
  const { steps, ...is } = after;
  return shallow(prev, next) && shallow(was, is) && old.length === steps.length && old.every((step, at) => shallow(step, steps[at]!));
};

type StepsProps = Omit<ActivityBlockProps, "block"> & { block: ActivityBlockData };

/** Every step of a block, each opening on its own, as a work line and the status show them. */
export const Steps = memo(function Steps({ block, cwd, threadId, readOnly, harness, stepOpen, onToggle }: StepsProps) {
  const { steps, streaming } = block;
  const toolCard = (step: ToolStep) => {
    const key = stepExpandKey(step);
    return (
      <ToolCard
        key={step.key}
        call={step.call}
        open={stepOpen(key)}
        cwd={cwd}
        threadId={threadId}
        readOnly={readOnly}
        harness={harness}
        onToggle={() => onToggle(key)}
      />
    );
  };
  const renderStep = (step: ActivityStep) => {
    switch (step.kind) {
      case "commentary":
        return <ChatMarkdown key={step.key} text={step.text} className="py-1.5 text-sm text-foreground/85" />;
      case "notice":
        return <NoticeStepRow key={step.key} step={step} />;
      case "thought": {
        const key = stepExpandKey(step);
        return <ThoughtStep key={step.key} text={step.text} open={stepOpen(key)} streaming={streaming && step === steps.at(-1)} onToggle={() => onToggle(key)} />;
      }
      case "tool":
        return toolCard(step);
    }
  };

  return (
    <Trace className="gap-0">
                {groupExpandedSteps(steps).map((entry) =>
                  Array.isArray(entry) ? (
                    <TraceCollapsible key={`exp-${entry[0]!.key}`} className="py-1">
                      <TraceCollapsibleTrigger className="min-w-0">
                        <TraceLine>
                          <TraceIcon>
                            <FileText />
                          </TraceIcon>
                          <TraceTitle>{explorationSummary(entry)}</TraceTitle>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <Trace className="gap-0">{entry.map(toolCard)}</Trace>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  ) : (
                    renderStep(entry)
                  ),
                )}
    </Trace>
  );
}, sameBlock);

export const ActivityBlock = memo(function ActivityBlock(props: ActivityBlockProps) {
  const { block, stepOpen, onToggle } = props;
  const { steps, expanded, ended } = block;
  const failures = failedSteps(steps);
  const duration = block.durationMs === null ? null : formatDuration(block.durationMs);
  // Small notices with no work beside them are a line of their own.
  if (steps.every((step) => step.kind === "notice")) {
    return <div>{steps.map((step) => (step.kind === "notice" ? <NoticeStepRow key={step.key} step={step} /> : null))}</div>;
  }
  const summary = workSummary(steps);
  const counted = summary === null
    ? steps.some((step) => step.kind === "thought") ? "Thought" : "Worked"
    : `${summary.charAt(0).toUpperCase()}${summary.slice(1)}`;
  const title = ended === "limited" ? "Stopped by the usage limit"
    : ended !== null ? `Failed${duration === null ? "" : ` after ${duration}`}`
    : duration === null ? counted : `Worked for ${duration}`;
  // A line on the way is secondary to the words around it.
  const quiet = duration === null && ended === null;
  const notices = noticeSummary(steps);

  const line = (
    <TraceLine>
      <TraceIcon>{ended === "failed" ? <CircleAlert className="text-destructive" /> : ended === "limited" ? <Gauge className="text-warning" /> : <CircleCheck />}</TraceIcon>
      <TraceTitle className={quiet ? "text-2sm font-normal text-muted-foreground" : undefined}>{title}</TraceTitle>
      {quiet || summary === null ? null : <TraceDescription className="min-w-0 shrink truncate">{summary}</TraceDescription>}
      {failures > 0 ? <TraceDescription className="text-destructive">{`${failures} failed`}</TraceDescription> : null}
    </TraceLine>
  );

  return (
    <TraceCollapsible open={expanded} onOpenChange={() => onToggle(block.foldKey)} data-turn="done">
      {notices !== null && !expanded ? (
        <NoticeSummaryLine summary={notices} onOpen={() => onToggle(block.foldKey)} />
      ) : null}
      <div className={cn("flex min-h-6 min-w-0 items-center gap-2", expanded && STICKY_WORK_HEADER)}>
        <TraceCollapsibleTrigger className="min-w-0">{line}</TraceCollapsibleTrigger>
      </div>
      <TraceCollapsibleContent>
        <Steps {...props} stepOpen={stepOpen} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}, sameBlock);
