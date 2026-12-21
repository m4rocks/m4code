import {
  Brain,
  Check,
  Copy,
  GitBranch,
  MessageSquareQuote,
  RefreshCw,
  Share,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { Checkpoint } from "@/protocol/Checkpoint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import type { ConfigOption } from "@/protocol/ConfigOption";

import { RewindDialog } from "./RewindDialog";
import {
  copyText,
  forkFrom,
  otherModels,
  quoteMessage,
  retryTurn,
  retryWithHigherThinking,
  retryWithModel,
  rewindToMessage,
} from "../actions";
import { nextThinkingLevel } from "./retry.logic";
import { MessageActionButton } from "../parts";
import { checkpointForEntry } from "../timeline/timeline.logic";

/**
 * The actions on a message, ported from the old app's `user_actions`: a row of icon buttons at the end of the
 * message, muted until hovered, each with a tooltip that says what it does — and, when it cannot be used, why.
 *
 * A user message carries copy, rewind, retry with higher thinking (when the model has a level above), retry with
 * another model (a small menu) and fork. An agent message carries copy, share (on a phone), quote and fork.
 */

const iconClass = "size-[15px]";

/** Copy, with the 1.5 s tick the old app showed in place of the icon. */
function CopyAction({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  return (
    <MessageActionButton
      label={copied ? "Copied" : label}
      onClick={() => {
        copyText(text);
        setCopied(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? (
        <Check className={iconClass} aria-hidden />
      ) : (
        <Copy className={iconClass} aria-hidden />
      )}
    </MessageActionButton>
  );
}

/** The system share sheet, where there is one under a finger: a phone sends a message on to another app from here. */
const canShare = typeof navigator !== "undefined" && "share" in navigator && matchMedia("(pointer: coarse)").matches;

function ShareAction({ text }: { text: string }) {
  if (!canShare) return null;
  return (
    <MessageActionButton
      label="Share message"
      onClick={() => {
        navigator.share({ text }).catch(() => {
          // Dismissing the sheet rejects too; there is nothing to report.
        });
      }}
    >
      <Share className={iconClass} aria-hidden />
    </MessageActionButton>
  );
}

/** The models this turn can be retried with, in a menu under the button that opens it. */
function RetryModelAction({
  threadId,
  entryIndex,
  prompt,
  config,
}: {
  threadId: string;
  entryIndex: number;
  prompt: string | null;
  config: ConfigOption[];
}) {
  const models = otherModels(config);
  const category = config.find((option) => option.category === "model")?.category ?? "model";

  if (prompt === null) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <MessageActionButton label="Retry this turn, or with another model…">
          <RefreshCw className={iconClass} aria-hidden />
        </MessageActionButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-[220px]">
        <DropdownMenuItem className="text-[13.5px]" onSelect={() => void retryTurn(threadId, entryIndex, prompt)}>
          Retry this turn
        </DropdownMenuItem>
        {models.length > 0 ? <DropdownMenuSeparator /> : null}
        {models.map((model) => (
          <DropdownMenuItem
            key={model.value}
            className="text-[13.5px]"
            onSelect={() => void retryWithModel(threadId, entryIndex, prompt, category, model)}
          >
            <span className="min-w-0 truncate">{model.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AgentMessageActions({
  threadId,
  entryIndex,
  text,
  prompt,
  config,
}: {
  threadId: string;
  entryIndex: number;
  text: string;
  /** The user message this turn came from, for retry. */
  prompt?: string | null;
  config?: ConfigOption[];
}) {
  void prompt;
  void config;
  return (
    <div className="flex items-center gap-[4px]">
      <CopyAction text={text} label="Copy message" />
      <ShareAction text={text} />
      <MessageActionButton
        label="Quote in the composer"
        onClick={() => quoteMessage(threadId, text)}
      >
        <MessageSquareQuote className={iconClass} aria-hidden />
      </MessageActionButton>
      <MessageActionButton
        label="Fork the session from here"
        onClick={() => void forkFrom(threadId, entryIndex)}
      >
        <GitBranch className={iconClass} aria-hidden />
      </MessageActionButton>
    </div>
  );
}

export function UserMessageActions({
  threadId,
  entryIndex,
  text,
  checkpoints,
  config = [],
}: {
  threadId: string;
  entryIndex: number | null;
  text: string;
  checkpoints: Checkpoint[];
  config?: ConfigOption[];
}) {
  const [rewinding, setRewinding] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(true);
  // Copy works before the host assigns a position to rewind or fork from. It also
  // gives the footer its normal height on both touch and pointer devices.
  if (entryIndex === null) return <CopyAction text={text} label="Copy message" />;
  const thinking = nextThinkingLevel(config);
  // Only a message that started a turn of its own has a point to rewind to; a slash command does not.
  const checkpoint = checkpointForEntry(checkpoints, entryIndex);
  const canRewind = checkpoint !== null;

  return (
    <div className="flex items-center gap-[4px]">
      <CopyAction text={text} label="Copy message" />
      {canRewind ? (
        <MessageActionButton
          label="Edit and rewind to this message"
          onClick={() => {
            setRestoreFiles(true);
            setRewinding(true);
          }}
        >
          <Undo2 className={iconClass} aria-hidden />
        </MessageActionButton>
      ) : null}
      {thinking.kind === "unsupported" ? null : (
        <MessageActionButton
          label={
            thinking.kind === "higher"
              ? `Retry with ${thinking.level.label} thinking`
              : "Already at the highest thinking level"
          }
          disabled={thinking.kind !== "higher"}
          onClick={() => {
            if (thinking.kind === "higher") void retryWithHigherThinking(threadId, entryIndex, text, config);
          }}
        >
          <Brain className={iconClass} aria-hidden />
        </MessageActionButton>
      )}
      <RetryModelAction threadId={threadId} entryIndex={entryIndex} prompt={text} config={config} />
      <MessageActionButton
        label="Fork the session from here"
        onClick={() => void forkFrom(threadId, entryIndex)}
      >
        <GitBranch className={iconClass} aria-hidden />
      </MessageActionButton>

      {rewinding && checkpoint !== null ? (
        <RewindDialog
          open={rewinding}
          threadId={threadId}
          ordinal={checkpoint.ordinal}
          title="Rewind to before this message?"
          prompt={text}
          restoreFiles={restoreFiles}
          onRestoreFilesChange={setRestoreFiles}
          onOpenChange={setRewinding}
          onConfirm={() => {
            setRewinding(false);
            void rewindToMessage(threadId, entryIndex, text, checkpoints, restoreFiles);
          }}
        />
      ) : null}
    </div>
  );
}
