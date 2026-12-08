import {
  CircleAlert,
  GitCommitHorizontal,
  Info,
  LoaderCircle,
  SquareArrowOutUpRight,
  Undo2,
} from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";

import { AgentMessageActions, UserMessageActions } from "./MessageActions";
import { ChatMarkdown } from "./ChatMarkdown";
import { RewindDialog } from "./RewindDialog";
import { openCheckpoint, rewindToCheckpoint } from "./actions";
import type { TimelineRow } from "./timeline.logic";
import { Button } from "@/ui/button";

/** The plain rows of the conversation: what the user said, what the agent answered, notices and checkpoints. */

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
    <div className="group/message min-w-0 rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-xs tracking-wide text-subtle-foreground uppercase">You</span>
        <UserMessageActions
          threadId={threadId}
          entryIndex={row.index}
          text={row.text}
          checkpoints={checkpoints}
        />
      </div>
      <ChatMarkdown text={row.text} />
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

export function CheckpointRow({
  threadId,
  row,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "checkpoint" }>;
}) {
  const checkpoint = row.checkpoint;
  const [confirming, setConfirming] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(true);
  return (
    <div className="flex min-w-0 items-center gap-2 py-1 text-xs text-subtle-foreground">
      <span className="h-px flex-1 bg-border" aria-hidden />
      <span className="flex shrink-0 items-center gap-1">
        <GitCommitHorizontal className="size-3" aria-hidden />
        <span>Turn {checkpoint.ordinal + 1}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => openCheckpoint(threadId, checkpoint.ordinal)}
        className="h-5 px-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <SquareArrowOutUpRight aria-hidden />
        View changes
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => {
          setRestoreFiles(true);
          setConfirming(true);
        }}
        className="h-5 px-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <Undo2 aria-hidden />
        Rewind
      </Button>
      <RewindDialog
        open={confirming}
        title={`Rewind to before turn ${checkpoint.ordinal + 1}?`}
        prompt={checkpoint.prompt}
        restoreFiles={restoreFiles}
        onRestoreFilesChange={setRestoreFiles}
        onOpenChange={setConfirming}
        onConfirm={() => void rewindToCheckpoint(threadId, checkpoint.ordinal, restoreFiles)}
      />
      <span className="h-px flex-1 bg-border" aria-hidden />
    </div>
  );
}
