import {
  Brain,
  Check,
  Copy,
  GitBranch,
  MessageSquareQuote,
  RefreshCw,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { Checkpoint } from "@/protocol/Checkpoint";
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
} from "./actions";
import { nextThinkingLevel } from "./retry.logic";
import { MessageActionButton } from "./Trace";

/**
 * The actions on a message, ported from the old app's `user_actions`: a row of 20px icon buttons at the end of the
 * message, muted until hovered, each with a tooltip that says what it does — and, when it cannot be used, why.
 *
 * A user message carries copy, rewind, retry with higher thinking (when the model has a level above), retry with
 * another model (a small menu) and fork. An agent message carries copy, quote and fork.
 */

const iconClass = "size-[12.5px]";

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

/** The models this turn can be retried with, under the button that opens it. */
function RetryModelAction({
  threadId,
  prompt,
  config,
}: {
  threadId: string;
  prompt: string | null;
  config: ConfigOption[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const models = otherModels(config);
  const category = config.find((option) => option.category === "model")?.category ?? "model";
  // A click anywhere else closes the list: choosing or dismissing it are the only two things it is for.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  if (prompt === null) return null;
  return (
    <span className="relative" ref={root}>
      <MessageActionButton
        label={open ? "Close the retry list" : "Retry this turn, or with another model…"}
        onClick={() => setOpen((current) => !current)}
      >
        <RefreshCw className={iconClass} aria-hidden />
      </MessageActionButton>
      {open ? (
        <div
          role="menu"
          className="absolute right-0 bottom-[24px] z-30 w-[220px] rounded-[8px] border border-panel-border bg-popover p-[4px] shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              if (prompt !== null) void retryTurn(threadId, prompt);
            }}
            className="flex h-[26px] w-full items-center rounded-[5px] px-[8px] text-left text-[12.5px] text-foreground hover:bg-row-hover"
          >
            <span className="min-w-0 truncate">Retry this turn</span>
          </button>
          <div className="my-[2px] h-px bg-border" aria-hidden />
          {models.map((model) => (
            <button
              key={model.value}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                if (prompt !== null) void retryWithModel(threadId, prompt, category, model.value);
              }}
              className="flex h-[26px] w-full items-center rounded-[5px] px-[8px] text-left text-[12.5px] text-foreground hover:bg-row-hover"
            >
              <span className="min-w-0 truncate">{model.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </span>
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
  prompt: string | null;
  config: ConfigOption[];
}) {
  void prompt;
  void config;
  return (
    <div className="flex items-center gap-[4px]">
      <CopyAction text={text} label="Copy message" />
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
  entryIndex: number;
  text: string;
  checkpoints: Checkpoint[];
  config?: ConfigOption[];
}) {
  const [rewinding, setRewinding] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(true);
  const thinking = nextThinkingLevel(config);

  return (
    <div className="flex items-center gap-[4px]">
      <CopyAction text={text} label="Copy message" />
      <MessageActionButton
        label="Edit and rewind to this message"
        onClick={() => {
          setRestoreFiles(true);
          setRewinding(true);
        }}
      >
        <Undo2 className={iconClass} aria-hidden />
      </MessageActionButton>
      {thinking.kind === "unsupported" ? null : (
        <MessageActionButton
          label={
            thinking.kind === "higher"
              ? `Retry with ${thinking.level.label} thinking`
              : "Already at the highest thinking level"
          }
          disabled={thinking.kind !== "higher"}
          onClick={() => {
            if (thinking.kind === "higher") void retryWithHigherThinking(threadId, text, config);
          }}
        >
          <Brain className={iconClass} aria-hidden />
        </MessageActionButton>
      )}
      <RetryModelAction threadId={threadId} prompt={text} config={config} />
      <MessageActionButton
        label="Fork the session from here"
        onClick={() => void forkFrom(threadId, entryIndex)}
      >
        <GitBranch className={iconClass} aria-hidden />
      </MessageActionButton>

      <RewindDialog
        open={rewinding}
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
    </div>
  );
}
