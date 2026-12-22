import { lastPathSegment } from "@/lib/path";
import { Composer } from "@/composer/Composer";
import { Check, CircleAlert, Eye, Gauge, PauseCircle } from "lucide-react";
import { useEffect } from "react";

import { PendingRequestCard } from "@/chat/dock/PendingRequests";
import { ChatMarkdown } from "@/chat/markdown/ChatMarkdown";
import { ChatTimeline } from "@/chat/timeline/ChatTimeline";
import { labeledOutput, titleInCwd, toolTextContent } from "@/chat/timeline/timeline.logic";
import { HarnessLogo } from "@/components/HarnessLogo";
import { harnessColorClass } from "@/lib/harness";
import type { ToolCall } from "@/protocol/ToolCall";
import { loadThread, releaseThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { SplitPaneFrame, SplitPaneHeader } from "@/shell/SplitPane";
import { Spinner } from "@/ui/spinner";

import { nativeToolPhase, subagentCurrentStep, subagentPhaseOfStatus, type SubagentPhase } from "./subagent.logic";

/**
 * Read-only transcript with controls for requests from the child beside the parent
 * conversation. Supports both m4code child sessions (`toolCallId === null`) and native harness subagent tool calls
 * (`toolCallId !== null`).
 */

function StatusPill({ phase }: { phase: SubagentPhase }) {
  switch (phase) {
    case "running":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-info/15 px-2 text-[12px] font-medium text-info">
          <Spinner className="size-[11px]" />
          Running
        </span>
      );
    case "waiting":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-warning/15 px-2 text-[12px] font-medium text-warning">
          Needs input
        </span>
      );
    case "done":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-success/15 px-2 text-[12px] font-medium text-success">
          <Check aria-hidden className="size-[11px]" />
          Done
        </span>
      );
    case "limited":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-warning/15 px-2 text-[12px] font-medium text-warning">
          <Gauge aria-hidden className="size-[11px]" />
          Usage limit
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-destructive/15 px-2 text-[12px] font-medium text-destructive">
          <CircleAlert aria-hidden className="size-[11px]" />
          Failed
        </span>
      );
    case "stopped":
      return (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-muted px-2 text-[12px] font-medium text-muted-foreground">
          <PauseCircle aria-hidden className="size-[11px]" />
          Stopped
        </span>
      );
  }
}

function ReadOnlyBadge() {
  return (
    <span
      title="Subagent pane is read-only"
      className="inline-flex h-5 items-center gap-1 rounded-full bg-card px-2 text-[12px] font-medium text-subtle-foreground"
    >
      <Eye aria-hidden className="size-[11px]" />
      Read-only
    </span>
  );
}

/** Read-only view for a native harness subagent that lives as a single tool call in the parent thread. */
function NativeSubagentBody({ call, cwd }: { call: ToolCall; cwd: string | null }) {
  const labeled = labeledOutput(call);
  const textParts = toolTextContent(call);
  const hasBody = labeled.length > 0 || textParts.length > 0;

  return (
    <div className="scroll-thin flex h-full min-h-0 flex-col gap-4 overflow-y-auto px-5 py-5">
      <div className="flex flex-col gap-1 rounded-lg bg-background px-3.5 py-2.5">
        <span className="text-[12.5px] font-medium text-subtle-foreground">
          {call.subagent ?? "Subagent"}
        </span>
        <span className="text-[14px] font-medium text-foreground">{titleInCwd(call, cwd)}</span>
      </div>

      {hasBody ? (
        <div className="flex flex-col gap-3">
          {textParts.map((part, index) => (
            <div key={index} className="rounded-lg bg-background px-3.5 py-3 text-[13.5px]">
              <ChatMarkdown text={part} />
            </div>
          ))}
          {labeled.map(([label, text]) => (
            <div key={label} className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-subtle-foreground">{label}</span>
              <pre className="overflow-x-auto rounded-lg bg-inset p-3 font-mono text-[12.5px] leading-[1.5] whitespace-pre-wrap text-foreground">
                {text}
              </pre>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center text-[13px] text-subtle-foreground">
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
  const detail = useAppStore((state) => state.details[threadId]);
  const isNative = toolCallId !== null;

  // The main chat releases its subscription when changing sessions. Take it over if this pane still
  // needs the thread, including a native tool call shown from the previous parent.
  const selected = useSelection((s) => s.threadId === threadId);
  useEffect(() => {
    if (selected) return;
    void loadThread(threadId);
    return () => {
      if (useSelection.getState().threadId !== threadId) {
        releaseThread(threadId);
      }
    };
  }, [selected, threadId]);

  if (isNative) {
    const call = (detail?.entries ?? []).find(
      (entry): entry is { Tool: ToolCall } => "Tool" in entry && entry.Tool.id === toolCallId,
    )?.Tool;
    const harness = thread?.harness ?? "claude";
    const parentWorking = thread !== undefined && subagentPhaseOfStatus(thread.status) === "running";
    const phase: SubagentPhase = call === undefined ? "stopped" : nativeToolPhase(call, parentWorking);

    return (
      <SplitPaneFrame
        header={
          <SplitPaneHeader
            icon={<HarnessLogo harness={harness} size={15} className={harnessColorClass(harness)} />}
            title={call ? titleInCwd(call, thread?.cwd ?? null) : "Subagent"}
            subtitle={call?.subagent ?? undefined}
            badge={
              <span className="flex items-center gap-1.5">
                <StatusPill phase={phase} />
                <ReadOnlyBadge />
              </span>
            }
            closeLabel="Close subagent pane"
          />
        }
      >
        {call ? (
          <NativeSubagentBody call={call} cwd={thread?.cwd ?? null} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-6 text-[13px] text-subtle-foreground">
            This subagent step is no longer available.
          </div>
        )}
      </SplitPaneFrame>
    );
  }

  // A session of the user's own, opened beside another: it is talked to here as it is in the main pane.
  const own = thread !== undefined && thread.parentId === null;
  const harness = thread?.harness ?? "claude";
  const phase = thread ? subagentPhaseOfStatus(thread.status, thread.statusReason) : "stopped";
  const step = thread ? subagentCurrentStep(thread, detail) : null;
  const hasEntries = (detail?.entries.length ?? 0) > 0;
  const pending = selected || own ? [] : detail?.state?.pending ?? [];

  return (
    <SplitPaneFrame
      className={own ? "border-l-2 border-panel-border bg-background focus-within:border-info/70" : undefined}
      header={
        <SplitPaneHeader
          icon={<HarnessLogo harness={harness} size={15} className={harnessColorClass(harness)} />}
          title={thread?.title ?? "Subagent"}
          subtitle={own ? lastPathSegment(thread.cwd) : (thread?.model ?? undefined)}
          badge={
            <span className="flex items-center gap-1.5">
              <StatusPill phase={phase} />
              {pending.length === 0 && !own && <ReadOnlyBadge />}
            </span>
          }
          closeLabel={own ? "Close this pane" : "Close subagent pane"}
        />
      }
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {hasEntries ? (
          <ChatTimeline key={threadId} threadId={threadId} readOnly />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
            <div className="grid size-9 place-items-center rounded-lg bg-card">
              <HarnessLogo harness={harness} size={18} className={harnessColorClass(harness)} />
            </div>
            <div className="text-[14px] font-medium text-foreground">{thread?.title ?? "Subagent"}</div>
            <div className="flex items-center gap-1.5 text-[13px] text-subtle-foreground">
              {phase === "running" ? <Spinner className="size-[13px]" /> : null}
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
          <div className="shrink-0 bg-card px-4 py-2.5">
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-lg bg-warning/12 px-3 py-2 text-[13px] leading-[1.4]"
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
