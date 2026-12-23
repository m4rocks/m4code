import { Brain, CircleAlert, CircleCheck, CircleQuestionMark, CircleStop, FileText, Gauge, MessageSquare } from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { Spinner } from "@/ui/spinner";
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
import { LiveElapsed } from "../parts";
import {
  explorationSummary,
  failedSteps,
  groupExpandedSteps,
  noticeSummary,
  stepExpandKey,
  stepLine,
  workSummary,
  type ToolStep,
} from "./activity.logic";
import type { ActivityBlockData, ActivityStep } from "./fold.logic";
import { NoticeStepRow, NoticeSummaryLine } from "./NoticeStep";
import { formatDuration } from "./status.logic";
import { ToolCard, ToolGlyph } from "./ToolCard";
import { toolCallIsLive } from "./timeline.logic";

/**
 * A turn's work as one line, on AI Elements' trace (their chain of thought): `Worked for 1m 3s · edited 2 files` once
 * it is done, `Working` with its last two steps under it while it works, and every step under it when opened. The
 * agent's last message sits under the trace, so the line is all a finished turn shows of how it got there.
 */

/** One row of the live tail; its height is the 1.5rem the tail scrolls by (`trace-tail-scroll` in theme.css). */
function TailRow({ icon, running, children }: { icon: ReactNode; running: boolean; children: string }) {
  return (
    <div className="flex h-6 min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground [&_svg]:size-3.5">
        {icon}
      </span>
      <span className={cn("min-w-0 truncate", running && "shimmer")}>{children}</span>
    </div>
  );
}

const TAIL = "mt-0.5 ml-[calc(--spacing(2)-1px)] border-l pl-4";

/**
 * Stands where the turn's trace will be, from the moment a message is sent until the host starts its turn: the
 * agent's CLI can take seconds to load, and the screen must not sit still meanwhile. Uses the same `Working` line
 * and tail as `ActivityBlock`, so handing over to it at the same virtualizer key never jumps.
 */
export function StartingRow({ harness, name, starting }: { harness: Harness; name: string; starting: boolean }) {
  return (
    <div data-turn="starting" aria-live="polite" className="py-1">
      <div className="flex min-h-7 min-w-0 items-center gap-2">
        <div className="flex min-w-0">
          <TraceLine status="running">
            <TraceIcon>
              <Spinner className="size-3.5" />
            </TraceIcon>
            <TraceTitle>Working</TraceTitle>
          </TraceLine>
        </div>
      </div>
      {starting ? (
        <div className={TAIL}>
          <TailRow icon={<HarnessLogo harness={harness} size={14} />} running>
            {`Starting ${name}`}
          </TailRow>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The last two steps of a working turn, small, under its line: a glance at what the agent is doing without opening
 * the trace. A step that arrives while the reader watches scrolls the two up by one; the ones there when the session
 * opened just sit there.
 */
function LiveTail({
  steps,
  cwd,
  harness,
  streaming,
}: {
  steps: ActivityStep[];
  cwd: string | null;
  harness?: Harness;
  streaming: boolean;
}) {
  // Notices have the summary line above the trace; the tail is what the agent itself is doing.
  const rows = steps.filter((step) => step.kind !== "notice").slice(-3);
  const newest = rows[rows.length - 1]?.key;
  const [opened] = useState(newest);
  const scrolls = rows.length === 3;
  return (
    <div className={cn(TAIL, "overflow-hidden")} style={{ height: `${Math.min(rows.length, 2) * 1.5}rem` }}>
      <div
        key={newest}
        style={
          scrolls
            ? { transform: "translateY(-1.5rem)", animation: newest === opened ? undefined : "trace-tail-scroll 220ms ease-out" }
            : undefined
        }
      >
        {rows.map((step) => (
          <TailRow
            key={step.key}
            icon={step.kind === "tool" ? <ToolGlyph call={step.call} harness={harness} /> : step.kind === "thought" ? <Brain /> : <MessageSquare />}
            running={step.kind === "tool" ? toolCallIsLive(step.call) : step.kind === "thought" && streaming && step.key === newest}
          >
            {stepLine(step, cwd)}
          </TailRow>
        ))}
      </div>
    </div>
  );
}

function ThoughtStep({ text, open, streaming, onToggle }: { text: string; open: boolean; streaming: boolean; onToggle: () => void }) {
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
        <ChatMarkdown text={text} className="text-[13px] text-muted-foreground" />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

interface ActivityBlockProps {
  block: ActivityBlockData;
  cwd: string | null;
  threadId: string;
  /** Shown in a subagent pane, which opens no pane of its own. */
  readOnly: boolean;
  harness?: Harness;
  /** Ctrl+O: every line of every output. */
  full: boolean;
  stepOpen: (key: string) => boolean;
  /** Opens or closes the block or one of its steps, by its key. */
  onToggle: (key: string) => void;
  /** What the running turn is blocked on, when it waits for the user rather than works. */
  waiting: "permission" | "question" | null;
}

export const ActivityBlock = memo(function ActivityBlock({
  block,
  cwd,
  threadId,
  readOnly,
  harness,
  full,
  stepOpen,
  onToggle,
  waiting,
}: ActivityBlockProps) {
  const { steps, live, expanded, ended, streaming } = block;
  const failures = failedSteps(steps);
  const duration = block.durationMs === null ? null : formatDuration(block.durationMs);
  const title = live
    ? waiting === "permission" ? "Waiting for your approval" : waiting === "question" ? "Waiting for your answer" : streaming ? "Thinking" : "Working"
    : ended === "limited" ? "Stopped by the usage limit"
    : ended !== null ? `${ended === "stopped" ? "Stopped" : "Failed"}${duration === null ? "" : ` after ${duration}`}`
    : duration === null ? "Worked" : `Worked for ${duration}`;
  const summary = live ? null : workSummary(steps);
  const notices = noticeSummary(steps);

  const line = (
    <TraceLine status={live && waiting === null ? "running" : undefined}>
      <TraceIcon>{waiting !== null ? <CircleQuestionMark className="text-info" /> : live ? <Spinner className="size-3.5" /> : ended === "failed" ? <CircleAlert className="text-destructive" /> : ended === "limited" ? <Gauge className="text-warning" /> : ended === "stopped" ? <CircleStop /> : <CircleCheck />}</TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {live ? (
        <TraceDescription>
          {block.startedAt === null ? null : <LiveElapsed startedAt={block.startedAt} />}
        </TraceDescription>
      ) : summary === null ? null : (
        <TraceDescription className="min-w-0 shrink truncate">{summary}</TraceDescription>
      )}
      {failures > 0 ? <TraceDescription className="text-destructive">{`${failures} failed`}</TraceDescription> : null}
    </TraceLine>
  );

  const toolCard = (step: ToolStep) => {
    const key = stepExpandKey(step);
    return (
      <ToolCard
        key={step.key}
        call={step.call}
        open={stepOpen(key)}
        full={full}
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
        return <ChatMarkdown key={step.key} text={step.text} className="py-1.5 text-[13.5px] text-foreground/85" />;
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
    <TraceCollapsible
      open={expanded && steps.length > 0}
      onOpenChange={() => {
        if (steps.length > 0) onToggle(block.foldKey);
      }}
      data-turn={live ? "working" : "done"}
      aria-live={live ? "polite" : undefined}
      className="py-1"
    >
      {notices !== null && !expanded ? (
        <NoticeSummaryLine summary={notices} onOpen={() => onToggle(block.foldKey)} />
      ) : null}
      <div
        className={cn(
          "flex min-h-7 min-w-0 items-center gap-2",
          expanded && steps.length > 0 && "sticky top-0 z-10 -mx-2 bg-background px-2 py-1",
        )}
      >
        {steps.length > 0 ? (
          <TraceCollapsibleTrigger className="min-w-0">{line}</TraceCollapsibleTrigger>
        ) : (
          <div className="flex min-w-0">{line}</div>
        )}
      </div>
      {live && !expanded && steps.some((step) => step.kind !== "notice") ? <LiveTail steps={steps} cwd={cwd} harness={harness} streaming={streaming} /> : null}
      {steps.length > 0 ? (
        <TraceCollapsibleContent>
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
        </TraceCollapsibleContent>
      ) : null}
    </TraceCollapsible>
  );
});
