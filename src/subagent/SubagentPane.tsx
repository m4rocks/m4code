import { lastPathSegment } from "@/lib/path";
import { Composer } from "@/composer/Composer";
import { Check, CircleAlert, CircleQuestionMark, Eye, Gauge, PauseCircle, type LucideIcon } from "lucide-react";

import { useFollowThread } from "@/chat/actions";
import { PendingRequestCard } from "@/chat/dock/PendingRequests";
import { ChatMarkdown } from "@/chat/markdown/ChatMarkdown";
import { ChatTimeline } from "@/chat/timeline/ChatTimeline";
import { labeledOutput, titleInCwd, toolTextContent } from "@/chat/timeline/timeline.logic";
import { HarnessLogo } from "@/components/HarnessLogo";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { ToolCall } from "@/protocol/ToolCall";
import { useSelection } from "@/runtime/selection";
import { useModelName } from "@/runtime/modelName";
import { useAppStore } from "@/runtime/store";
import { SplitPaneFrame, SplitPaneHeader } from "@/shell/SplitPane";
import { Spinner } from "@/ui/spinner";

import { nativeToolPhase, subagentCurrentStep, subagentPhaseOfStatus, type SubagentPhase } from "./subagent.logic";

/**
 * Read-only transcript with controls for requests from the child beside the parent
 * conversation. Supports both m4code child sessions (`toolCallId === null`) and native harness subagent tool calls
 * (`toolCallId !== null`).
 */

const PILL = "inline-flex h-5 items-center gap-1 rounded-full px-2 text-xs font-medium";

const NO_PENDING: PendingRequest[] = [];

const PHASES: Record<SubagentPhase, { icon?: LucideIcon; label: string; tone: string }> = {
  running: { label: "Running", tone: "bg-info/15 text-info" },
  waiting: { icon: CircleQuestionMark, label: "Needs input", tone: "bg-info/15 text-info" },
  done: { icon: Check, label: "Done", tone: "bg-success/15 text-success" },
  limited: { icon: Gauge, label: "Usage limit", tone: "bg-warning/15 text-warning" },
  failed: { icon: CircleAlert, label: "Failed", tone: "bg-destructive/15 text-destructive" },
  stopped: { icon: PauseCircle, label: "Stopped", tone: "bg-muted text-muted-foreground" },
};

function Badges({ phase, readOnly }: { phase: SubagentPhase; readOnly: boolean }) {
  const { icon: Icon, label, tone } = PHASES[phase];
  return (
    <span className="flex items-center gap-1.5">
      <span title={label} className={cn(PILL, tone)}>
        {phase === "running" ? <Spinner className="size-3" /> : Icon ? <Icon aria-hidden className="size-3" /> : null}
        {/* In a narrow pane its icon and colour say it, and the words make room for the title and the model. */}
        <span className="@max-[420px]:sr-only">{label}</span>
      </span>
      {readOnly ? (
        <span role="img" aria-label="Read-only" title="Read-only" className="text-subtle-foreground @max-[420px]:hidden">
          <Eye aria-hidden className="size-3.5" />
        </span>
      ) : null}
    </span>
  );
}

/** Read-only view for a native harness subagent that lives as a single tool call in the parent thread. */
function NativeSubagentBody({ call, cwd }: { call: ToolCall; cwd: string | null }) {
  const labeled = labeledOutput(call);
  const textParts = toolTextContent(call);
  const hasBody = labeled.length > 0 || textParts.length > 0;

  return (
    <div className="scroll-thumb flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4">
      <div className="flex flex-col gap-1 rounded-lg bg-background px-3 py-2.5">
        <span className="text-xs font-medium text-subtle-foreground">
          {call.subagent ?? "Subagent"}
        </span>
        <span className="text-sm font-medium text-foreground">{titleInCwd(call, cwd)}</span>
      </div>

      {hasBody ? (
        <div className="flex flex-col gap-3">
          {textParts.map((part, index) => (
            <div key={index} className="rounded-lg bg-background px-3 py-3 text-sm">
              <ChatMarkdown text={part} />
            </div>
          ))}
          {labeled.map(([label, text]) => (
            <div key={label} className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-subtle-foreground">{label}</span>
              <pre className="overflow-x-auto rounded-lg bg-inset p-3 font-mono text-2sm leading-[1.5] whitespace-pre-wrap text-foreground">
                {text}
              </pre>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center text-2sm text-subtle-foreground">
          {call.status === "Running" || call.status === "Pending" ? (
            <>
              <Spinner className="size-4 text-muted-foreground" />
              <span>Subagent is working…</span>
            </>
          ) : (
            <span>No output recorded for this subagent call.</span>
          )}
        </div>
      )}
    </div>
  );
}

export function SubagentPane({
  threadId,
  toolCallId = null,
}: {
  threadId: string;
  toolCallId?: string | null;
}) {
  const thread = useAppStore((state) => state.threads[threadId]);
  // Held here too while this pane still needs it, including for a native tool call shown from the previous parent.
  useFollowThread(threadId);
  const selected = useSelection((s) => s.threadId === threadId);
  const harness = thread?.harness ?? "claude";
  const model = useModelName(threadId, harness, thread?.model ?? null);
  const own = thread !== undefined && thread.parentId === null;
  // Targeted detail selectors, never the whole detail: a streamed token replaces the entries array, and
  // subscribing to it re-rendered this header on every chunk. Each selector below stands still unless the
  // one thing it names actually changes, and stands still permanently in the branch that never reads it.
  const entriesLength = useAppStore((state) =>
    toolCallId !== null ? 0 : (state.details[threadId]?.entries.length ?? 0),
  );
  const call = useAppStore((state) =>
    toolCallId === null
      ? undefined
      : (state.details[threadId]?.entries ?? []).find(
          (entry): entry is { Tool: ToolCall } => "Tool" in entry && entry.Tool.id === toolCallId,
        )?.Tool,
  );
  const pending = useAppStore((state) =>
    toolCallId !== null || selected
      ? NO_PENDING
      : (state.details[threadId]?.state?.pending ?? NO_PENDING),
  );

  if (toolCallId !== null) {
    const parentWorking = thread !== undefined && subagentPhaseOfStatus(thread.status) === "running";
    const phase: SubagentPhase = call === undefined ? "stopped" : nativeToolPhase(call, parentWorking);

    return (
      <SplitPaneFrame
        header={
          <SplitPaneHeader
            icon={<HarnessLogo harness={harness} size={16} className={harnessColorClass(harness)} />}
            title={call ? titleInCwd(call, thread?.cwd ?? null) : "Subagent"}
            subtitle={call?.subagent ?? undefined}
            badge={<Badges phase={phase} readOnly />}
            closeLabel="Close subagent pane"
          />
        }
      >
        {call ? (
          <NativeSubagentBody call={call} cwd={thread?.cwd ?? null} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-2sm text-subtle-foreground">
            This subagent step is no longer available.
          </div>
        )}
      </SplitPaneFrame>
    );
  }

  // A session of the user's own, opened beside another: it is talked to here as it is in the main pane.
  const phase = thread ? subagentPhaseOfStatus(thread.status, thread.statusReason) : "stopped";
  // The step is only drawn in the no-transcript placeholder, where the entries are empty by definition, so
  // it never needs the entries themselves; with a transcript the timeline carries the live step.
  const step = entriesLength > 0 || thread === undefined ? null : subagentCurrentStep(thread, undefined);
  const hasEntries = entriesLength > 0;

  return (
    <SplitPaneFrame
      className={own ? "border-l-2 border-panel-border bg-background focus-within:border-info/70" : undefined}
      header={
        <SplitPaneHeader
          icon={<HarnessLogo harness={harness} size={16} className={harnessColorClass(harness)} />}
          title={thread?.title ?? "Subagent"}
          subtitle={own ? lastPathSegment(thread.cwd) : (model ?? undefined)}
          badge={<Badges phase={phase} readOnly={pending.length === 0 && !own} />}
          closeLabel={own ? "Close this pane" : "Close subagent pane"}
        />
      }
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {hasEntries ? (
          <ChatTimeline key={threadId} threadId={threadId} readOnly />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-5 text-center">
            <div className="grid size-9 place-items-center rounded-lg bg-card">
              <HarnessLogo harness={harness} size={20} className={harnessColorClass(harness)} />
            </div>
            <div className="text-sm font-medium text-foreground">{thread?.title ?? "Subagent"}</div>
            <div className="flex items-center gap-1.5 text-2sm text-subtle-foreground">
              {phase === "running" ? <Spinner className="size-3.5" /> : null}
              <span>{step ?? "No transcript available."}</span>
            </div>
          </div>
        )}
        {pending.length > 0 ? (
          <div className="shrink-0 border-t border-panel-border bg-background">
            <PendingRequestCard key={threadId} threadId={threadId} requests={pending} embedded />
          </div>
        ) : null}
        {own && !selected ? <div className="shrink-0 bg-background pt-2"><Composer key={threadId} threadId={threadId} beside /></div> : null}
        {phase === "limited" && !own ? (
          <div className="shrink-0 bg-card px-5 py-2.5">
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-lg bg-warning/12 px-3 py-2 text-2sm leading-[1.4]"
            >
              <Gauge aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">Usage limit reached</div>
                <div className="text-muted-foreground">
                  {thread?.statusReason ?? "This subagent ran out of usage and notified the parent session."}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </SplitPaneFrame>
  );
}
