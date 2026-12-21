import { ArrowLeftRight, FolderGit2, Gauge, Lightbulb, Minimize2 } from "lucide-react";

import { cn } from "@/lib/utils";
import { Spinner } from "@/ui/spinner";
import { TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

import type { NoticeSummary } from "./activity.logic";
import type { ActivityStep } from "./fold.logic";
import { NoticeCard } from "./NoticeCard";
import type { NoticeStepKind } from "./notice.logic";

/**
 * Informational notices inside a turn's trace: the summary above it while it is closed (one stack of overlapping icons,
 * then the notices in plain words), and each notice in its place among the steps once it is open.
 */

const NOTICE_STEP_COLORS: Record<NoticeStepKind, string> = {
  compaction: "text-info",
  handoff: "text-state-merged",
  worktree: "text-success",
  advisor: "text-warning",
  pacing: "text-warning",
};

export function NoticeStepGlyph({ kind, active = false }: { kind: NoticeStepKind; active?: boolean }) {
  if (active) return <Spinner className="size-3" />;
  switch (kind) {
    case "compaction":
      return <Minimize2 />;
    case "handoff":
      return <ArrowLeftRight />;
    case "worktree":
      return <FolderGit2 />;
    case "advisor":
      return <Lightbulb />;
    case "pacing":
      return <Gauge />;
  }
}

/** The line above a closed trace; pressing it opens the trace. */
export function NoticeSummaryLine({ summary, onOpen }: { summary: NoticeSummary; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${summary.text}. Show in the trace`}
      className="group/notices flex min-h-6 max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-[12.5px] text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
    >
      <span aria-hidden className="flex shrink-0 items-center ps-1">
        {summary.kinds.map((kind) => (
          <span
            key={kind}
            className={cn(
              "-ms-1 flex size-[18px] items-center justify-center rounded-full border bg-background [&_svg]:size-2.5",
              NOTICE_STEP_COLORS[kind],
            )}
          >
            <NoticeStepGlyph kind={kind} />
          </span>
        ))}
      </span>
      <span className="min-w-0 truncate">{summary.text}</span>
    </button>
  );
}

/** One notice in the open trace: a divider for what changes the agent's context or folder, a quiet line otherwise. */
export function NoticeStepRow({ step }: { step: Extract<ActivityStep, { kind: "notice" }> }) {
  const { notice } = step;
  if (notice.boundary) {
    return (
      <NoticeCard
        icon={<NoticeStepGlyph kind={notice.kind} active={notice.active} />}
        tone={notice.kind === "worktree" ? "fresh" : notice.kind === "handoff" ? "handoff" : "compaction"}
        description={step.text}
        wrapDescription
        className="my-1"
      />
    );
  }
  return (
    <div className="py-1">
      <TraceLine>
        <TraceIcon className={NOTICE_STEP_COLORS[notice.kind]}>
          <NoticeStepGlyph kind={notice.kind} />
        </TraceIcon>
        <TraceTitle className="min-w-0 whitespace-normal break-words font-normal text-muted-foreground">{step.text}</TraceTitle>
      </TraceLine>
    </div>
  );
}
