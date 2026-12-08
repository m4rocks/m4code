import {
  Brain,
  Copy,
  GitBranch,
  MessageSquareQuote,
  Pencil,
  RotateCcw,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { Button } from "@/ui/button";

import { RewindDialog } from "./RewindDialog";
import {
  copyText,
  forkFrom,
  quoteMessage,
  retryTurn,
  retryWithHigherThinking,
  rewindToMessage,
} from "./actions";
import { nextThinkingLevel } from "./retry.logic";

/**
 * The per-message actions m4code keeps from the GPUI app. They stay invisible until the pointer or keyboard
 * reaches the message, so a long conversation reads as prose rather than a toolbar wall.
 */

function MessageAction({
  label,
  icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "text-subtle-foreground transition-opacity hover:text-foreground",
        "opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 focus-visible:opacity-100",
      )}
    >
      {icon}
    </Button>
  );
}

function ActionRow({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex items-center gap-0.5", className)}>{children}</div>;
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
  prompt: string | null;
  config: ConfigOption[];
}) {
  const nextThinking = nextThinkingLevel(config);
  return (
    <ActionRow>
      <MessageAction
        label="Copy this message"
        icon={<Copy />}
        onClick={() => copyText(text)}
      />
      <MessageAction
        label="Quote in the composer"
        icon={<MessageSquareQuote />}
        onClick={() => quoteMessage(threadId, text)}
      />
      <MessageAction
        label="Retry this turn"
        icon={<RotateCcw />}
        disabled={prompt === null}
        onClick={() => {
          if (prompt !== null) void retryTurn(threadId, prompt);
        }}
      />
      <MessageAction
        label={
          nextThinking.kind === "higher"
            ? `Retry with ${nextThinking.level.label} thinking`
            : nextThinking.kind === "at-max"
              ? "Already at the highest thinking level"
              : "This agent has no thinking levels"
        }
        icon={<Brain />}
        disabled={prompt === null || nextThinking.kind !== "higher"}
        onClick={() => {
          if (prompt !== null) void retryWithHigherThinking(threadId, prompt, config);
        }}
      />
      <MessageAction
        label="Fork the session from here"
        icon={<GitBranch />}
        onClick={() => void forkFrom(threadId, entryIndex)}
      />
    </ActionRow>
  );
}

export function UserMessageActions({
  threadId,
  entryIndex,
  text,
  checkpoints,
}: {
  threadId: string;
  entryIndex: number;
  text: string;
  checkpoints: Checkpoint[];
}) {
  const [rewinding, setRewinding] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(true);

  return (
    <ActionRow>
      <MessageAction label="Copy this message" icon={<Copy />} onClick={() => copyText(text)} />
      <MessageAction
        label="Edit and rewind to this message"
        icon={<Pencil />}
        onClick={() => {
          setRestoreFiles(true);
          setRewinding(true);
        }}
      />
      <RewindDialog
        open={rewinding}
        title="Rewind to before this message?"
        prompt={text}
        restoreFiles={restoreFiles}
        onRestoreFilesChange={setRestoreFiles}
        onOpenChange={setRewinding}
        onConfirm={() => void rewindToMessage(threadId, entryIndex, text, checkpoints, restoreFiles)}
      />
    </ActionRow>
  );
}
