import { CircleAlert, Info, LoaderCircle } from "lucide-react";

import { cn } from "@/lib/utils";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";

import { AgentMessageActions, UserMessageActions } from "./MessageActions";
import { ChatMarkdown } from "./ChatMarkdown";
import type { TimelineRow } from "./timeline.logic";

/** The plain rows of the conversation: what the user said, what the agent answered, and notices. */

export function UserMessageRow({
  threadId,
  row,
  checkpoints,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "user" }>;
  checkpoints: Checkpoint[];
}) {
  return (
    <div className="group/message flex min-w-0 flex-col items-end gap-1">
      <div className="max-w-[85%] min-w-0 rounded-2xl bg-secondary px-4 py-2.5">
        <ChatMarkdown text={row.text} />
      </div>
      <UserMessageActions
        threadId={threadId}
        entryIndex={row.index}
        text={row.text}
        checkpoints={checkpoints}
      />
    </div>
  );
}

export function AgentMessageRow({
  threadId,
  row,
  prompt,
  config,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "agent" }>;
  prompt: string | null;
  config: ConfigOption[];
}) {
  return (
    <div className="group/message min-w-0">
      <ChatMarkdown text={row.text} />
      <div className="mt-0.5 flex items-center gap-0.5">
        <AgentMessageActions
          threadId={threadId}
          entryIndex={row.index}
          text={row.text}
          prompt={prompt}
          config={config}
        />
      </div>
    </div>
  );
}

export function NoticeRow({ row }: { row: Extract<TimelineRow, { kind: "notice" }> }) {
  const busy = row.event?.active === true;
  return (
    <div
      role="note"
      className={cn(
        "flex min-w-0 items-center gap-1.5 py-0.5 text-xs",
        row.error ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {busy ? (
        <LoaderCircle className="size-3 shrink-0 animate-spin" aria-hidden />
      ) : row.error ? (
        <CircleAlert className="size-3 shrink-0" aria-hidden />
      ) : (
        <Info className="size-3 shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1">{row.text}</span>
    </div>
  );
}

export function BoundaryRow({ row }: { row: Extract<TimelineRow, { kind: "boundary" }> }) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-1 text-xs text-subtle-foreground">
      <span className="h-px flex-1 bg-border" aria-hidden />
      <span className="shrink-0">{row.text}</span>
      <span className="h-px flex-1 bg-border" aria-hidden />
    </div>
  );
}
