import { Brain, ChevronRight, CircleQuestionMark, ShieldAlert } from "lucide-react";
import { useState, type ReactNode } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useModelName } from "@/runtime/modelName";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { subagentCurrentStep } from "@/subagent/subagent.logic";
import { Reveal } from "@/ui/reveal";
import { Spinner } from "@/ui/spinner";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

import { plural } from "../markdown/markdown.logic";
import { LiveElapsed } from "../parts";
import { Steps, STICKY_WORK_HEADER } from "./ActivityBlock";
import { noticeSummary, stepLine } from "./activity.logic";
import type { ActivityStep } from "./fold.logic";
import { NoticeSummaryLine } from "./NoticeStep";
import type { TimelineStatus as Status } from "./status.logic";
import { toolCallIsLive } from "./timeline.logic";
import { ToolGlyph } from "./ToolCard";

/**
 * The one thing that says something is going on: at the end of the conversation, `Working` with the elapsed time and the
 * last two steps, which opens to every step since the last row; as one line at the bottom edge while that place is out
 * of view; and what else a session can be at.
 */

/** One row of the live tail; its height is the 1.5rem the tail scrolls by (`trace-tail-scroll` in theme.css). */
function TailRow({ icon, running, children }: { icon: ReactNode; running: boolean; children: string }) {
  return (
    <div className="flex h-6 min-w-0 items-center gap-2 text-2sm text-muted-foreground">
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground [&_svg]:size-3.5">
        {icon}
      </span>
      <span className={cn("min-w-0 truncate", running && "shimmer")}>{children}</span>
    </div>
  );
}

/** Two rows tall whatever it holds, so the text above never moves as steps come and go. */
const TAIL = "mt-0.5 ml-[calc(--spacing(2)-1px)] h-12 overflow-hidden border-l pl-4";

/** The last two steps. One that arrives while the reader watches scrolls the two up by one. */
function LiveTail({ steps, cwd, harness, streaming }: { steps: ActivityStep[]; cwd: string | null; harness?: Harness; streaming: boolean }) {
  const newest = steps.at(-1)?.key;
  const [opened] = useState(newest);
  const scrolls = steps.length === 3;
  return (
    <div
      key={newest}
      style={
        scrolls
          ? { transform: "translateY(-1.5rem)", animation: newest === opened ? undefined : "trace-tail-scroll 220ms ease-out" }
          : undefined
      }
    >
      {steps.map((step) => (
        <TailRow
          key={step.key}
          icon={step.kind === "tool" ? <ToolGlyph call={step.call} harness={harness} /> : <Brain />}
          running={step.kind === "tool" ? toolCallIsLive(step.call) : streaming && step.key === newest}
        >
          {stepLine(step, cwd)}
        </TailRow>
      ))}
    </div>
  );
}

function Header({ icon, title, running, children }: { icon: ReactNode; title: string; running: boolean; children?: ReactNode }) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-2">
      <TraceLine status={running ? "running" : undefined}>
        <TraceIcon>{icon}</TraceIcon>
        <TraceTitle>{title}</TraceTitle>
        {children}
      </TraceLine>
    </div>
  );
}

const tailSteps = (steps: ActivityStep[]) => steps.filter((step) => step.kind !== "notice").slice(-3);

const TITLES = { working: "Working", thinking: "Thinking", permission: "Waiting for your approval", question: "Waiting for your answer" } as const;

function SubagentStepRow({ agent, readOnly }: { agent: ThreadSummary; readOnly: boolean }) {
  const detail = useAppStore((state) => state.details[agent.id]);
  const model = useModelName(agent.id, agent.harness, agent.model);
  const content = (
    <>
      <HarnessLogo harness={agent.harness} size={14} className={harnessColorClass(agent.harness)} />
      <span className="max-w-[55%] min-w-0 truncate text-foreground">{agent.title}</span>
      {model === null ? null : <span className="max-w-1/2 shrink-0 truncate text-subtle-foreground">{model}</span>}
      <span className="min-w-0 flex-1 truncate text-subtle-foreground">{subagentCurrentStep(agent, detail)}</span>
    </>
  );
  const row = "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-2sm";
  return readOnly ? (
    <div className={row}>{content}</div>
  ) : (
    <button
      type="button"
      aria-label={`Inspect subagent ${agent.title}`}
      onClick={() => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: agent.id, toolCallId: null })}
      className={cn(row, "cursor-pointer outline-none hover:bg-row-hover/70 focus-visible:ring-1 focus-visible:ring-ring")}
    >
      {content}
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-subtle-foreground" />
    </button>
  );
}

/** The subagents still at work after the turn: opening shows them, and each opens beside the chat. */
function Subagents({ agents, readOnly }: { agents: ThreadSummary[]; readOnly: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <div className="flex min-h-7 min-w-0 items-center">
        <TraceCollapsibleTrigger className="min-w-0">
          <TraceLine status="running">
            <TraceIcon>
              <Spinner className="size-3.5" />
            </TraceIcon>
            <TraceTitle>{`${plural(agents.length, "subagent")} working`}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
      </div>
      <TraceCollapsibleContent>
        {open ? (
          <Trace className="max-h-[30dvh] gap-0 overflow-y-auto">
            {agents.map((agent) => (
              <SubagentStepRow key={agent.id} agent={agent} readOnly={readOnly} />
            ))}
          </Trace>
        ) : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

interface StatusProps {
  status: Status;
  cwd: string | null;
  threadId: string;
  harness?: Harness;
  /** The agent being started for a message on its way, when it is not running yet. */
  starting: { harness: Harness; name: string } | null;
  readOnly: boolean;
  stepOpen: (key: string) => boolean;
  onToggle: (key: string) => void;
}

/** The status in one line, for the bottom edge while its own place is out of view. */
export function TimelineStatusLine({ status, cwd, starting, onClick }: Pick<StatusProps, "status" | "cwd" | "starting"> & { onClick: () => void }) {
  const waiting = status.phase === "permission" || status.phase === "question";
  const title = status.phase === "starting" ? "Working"
    : status.phase === "subagents" ? `${plural(status.agents.length, "subagent")} working`
    : TITLES[status.phase];
  const work = "work" in status ? status.work : null;
  const step = work === null || work === undefined ? undefined : tailSteps(work.steps).at(-1);
  const detail = status.phase === "starting" && starting !== null ? `Starting ${starting.name}` : step === undefined ? null : stepLine(step, cwd);
  return (
    <button type="button" onClick={onClick} data-turn="pinned" aria-label={`${title}. Show the latest`} className="block w-full min-w-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring">
      <TraceLine status={waiting ? undefined : "running"}>
        <TraceIcon>{status.phase === "permission" ? <ShieldAlert className="text-warning" /> : status.phase === "question" ? <CircleQuestionMark className="text-info" /> : <Spinner className="size-3.5" />}</TraceIcon>
        <TraceTitle>{title}</TraceTitle>
        {"startedAt" in status && status.startedAt !== null ? (
          <TraceDescription>
            <LiveElapsed startedAt={status.startedAt} />
          </TraceDescription>
        ) : null}
        {detail === null ? null : <span className="min-w-0 truncate">{`· ${detail}`}</span>}
      </TraceLine>
    </button>
  );
}

export function TimelineStatus({ status, cwd, threadId, harness, starting, readOnly, stepOpen, onToggle }: StatusProps) {
  switch (status.phase) {
    case "starting":
      return (
        <div data-turn="starting" aria-live="polite">
          <Header icon={<Spinner className="size-3.5" />} title="Working" running />
          <div className={cn(TAIL, starting === null && "border-transparent")}>
            {starting === null ? null : (
              <TailRow icon={<HarnessLogo harness={starting.harness} size={14} />} running>{`Starting ${starting.name}`}</TailRow>
            )}
          </div>
        </div>
      );
    case "subagents":
      return (
        <div data-turn="subagents">
          <Subagents agents={status.agents} readOnly={readOnly} />
        </div>
      );
    default: {
      const waiting = status.phase === "permission" || status.phase === "question";
      const { work } = status;
      const steps = work?.steps ?? [];
      const notices = noticeSummary(steps);
      const open = work !== null && work.expanded;
      const header = (
        <TraceLine status={waiting ? undefined : "running"}>
          <TraceIcon>{status.phase === "permission" ? <ShieldAlert className="text-warning" /> : status.phase === "question" ? <CircleQuestionMark className="text-info" /> : <Spinner className="size-3.5" />}</TraceIcon>
          <TraceTitle>{TITLES[status.phase]}</TraceTitle>
          <TraceDescription>{status.startedAt === null ? null : <LiveElapsed startedAt={status.startedAt} />}</TraceDescription>
        </TraceLine>
      );
      return (
        <TraceCollapsible open={open} onOpenChange={() => work !== null && onToggle(work.foldKey)} data-turn="working" aria-live="polite">
          {notices !== null && !open ? <NoticeSummaryLine summary={notices} onOpen={() => onToggle(work!.foldKey)} /> : null}
          <div className={cn("flex min-h-7 min-w-0 items-center", open && STICKY_WORK_HEADER)}>
            {work === null ? header : <TraceCollapsibleTrigger className="min-w-0">{header}</TraceCollapsibleTrigger>}
          </div>
          <Reveal>{open ? null : (
            <div className={cn(TAIL, steps.length === 0 && "border-transparent")}>
              <LiveTail steps={tailSteps(steps)} cwd={cwd} harness={harness} streaming={status.phase === "thinking"} />
            </div>
          )}</Reveal>
          {work === null ? null : (
            <TraceCollapsibleContent>
              <Steps block={work} cwd={cwd} threadId={threadId} readOnly={readOnly} harness={harness} stepOpen={stepOpen} onToggle={onToggle} />
            </TraceCollapsibleContent>
          )}
        </TraceCollapsible>
      );
    }
  }
}
