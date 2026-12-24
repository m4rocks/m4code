import { Gauge, Lightbulb, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

import type { NoticeSummary } from "./activity.logic";
import type { ActivityStep } from "./fold.logic";
import type { NoticeStepKind } from "./notice.logic";

/**
 * Informational notices inside a turn's trace: the summary above it while it is closed (one stack of overlapping icons,
 * then the notices in plain words), and each notice in its place among the steps once it is open.
 */

const STEPS: Record<NoticeStepKind, { icon: LucideIcon; color: string }> = {
  advisor: { icon: Lightbulb, color: "text-warning" },
  pacing: { icon: Gauge, color: "text-warning" },
};

/** The line above a closed trace; pressing it opens the trace. */
export function NoticeSummaryLine({ summary, onOpen }: { summary: NoticeSummary; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${summary.text}. Show in the trace`}
      className="group/notices flex min-h-6 max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
    >
      <span aria-hidden className="flex shrink-0 items-center ps-1">
        {summary.kinds.map((kind) => {
          const { icon: Icon, color } = STEPS[kind];
          return (
            <span
              key={kind}
              className={cn("-ms-1 flex size-[18px] items-center justify-center rounded-full border bg-background [&_svg]:size-2.5", color)}
            >
              <Icon />
            </span>
          );
        })}
      </span>
      <span className="min-w-0 truncate">{summary.text}</span>
    </button>
  );
}

/** One notice where it happened, as a quiet line. */
export function NoticeStepRow({ step }: { step: Extract<ActivityStep, { kind: "notice" }> }) {
  const { icon: Icon, color } = STEPS[step.notice.kind];
  return (
    <div className="py-1">
      <TraceLine>
        <TraceIcon className={color}>
          <Icon />
        </TraceIcon>
        <TraceTitle className="min-w-0 whitespace-normal break-words font-normal text-muted-foreground">{step.text}</TraceTitle>
      </TraceLine>
    </div>
  );
}
