import {
  Brain,
  Check,
  Copy,
  Ellipsis,
  GitBranch,
  MessageSquareQuote,
  RefreshCw,
  Share,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";

import type { Checkpoint } from "@/protocol/Checkpoint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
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
 * another model (a small menu) and fork. An agent message carries copy, share (on a phone), quote and fork. A phone
 * shows copy and share and folds the rest into a menu.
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

/** One pick in an action's menu; `apart` sets it off from the ones above it. */
interface ActionChoice {
  label: string;
  apart?: boolean;
  run: () => void;
}

/** One thing to do with a message beyond copying it: a button that runs it, or one that opens its choices. */
type MessageAction = { label: string; icon: LucideIcon; disabled?: boolean } & (
  | { run: () => void }
  | { choices: ActionChoice[] }
);

function ActionChoices({ choices }: { choices: ActionChoice[] }) {
  return choices.map((choice, index) => (
    <Fragment key={index}>
      {choice.apart ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem className="text-[13.5px]" onSelect={choice.run}>
        <span className="min-w-0 truncate">{choice.label}</span>
      </DropdownMenuItem>
    </Fragment>
  ));
}

/**
 * Copy, then the rest: a button each where there is a pointer to hover them, and on a phone, where they would always
 * be on screen, folded behind one "More" that names them.
 */
function MessageActionRow({ text, share = false, actions }: { text: string; share?: boolean; actions: MessageAction[] }) {
  const narrow = useNarrow();
  return (
    <div className="flex items-center gap-[4px]">
      <CopyAction text={text} label="Copy message" />
      {share ? <ShareAction text={text} /> : null}
      {narrow ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <MessageActionButton label="More message actions">
              <Ellipsis className={iconClass} aria-hidden />
            </MessageActionButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {actions.map((action) =>
              "choices" in action ? (
                <DropdownMenuSub key={action.label}>
                  <DropdownMenuSubTrigger>
                    <action.icon aria-hidden />
                    {action.label}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <ActionChoices choices={action.choices} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : (
                <DropdownMenuItem key={action.label} disabled={action.disabled} onSelect={action.run}>
                  <action.icon aria-hidden />
                  {action.label}
                </DropdownMenuItem>
              ),
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        actions.map((action) =>
          "choices" in action ? (
            <DropdownMenu key={action.label}>
              <DropdownMenuTrigger asChild>
                <MessageActionButton label={action.label}>
                  <action.icon className={iconClass} aria-hidden />
                </MessageActionButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top" className="w-[220px]">
                <ActionChoices choices={action.choices} />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <MessageActionButton key={action.label} label={action.label} disabled={action.disabled} onClick={action.run}>
              <action.icon className={iconClass} aria-hidden />
            </MessageActionButton>
          ),
        )
      )}
    </div>
  );
}

export function AgentMessageActions({
  threadId,
  entryIndex,
  text,
}: {
  threadId: string;
  entryIndex: number;
  text: string;
}) {
  return (
    <MessageActionRow
      text={text}
      share
      actions={[
        { label: "Quote in the composer", icon: MessageSquareQuote, run: () => quoteMessage(threadId, text) },
        { label: "Fork the session from here", icon: GitBranch, run: () => void forkFrom(threadId, entryIndex) },
      ]}
    />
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
  const modelCategory = config.find((option) => option.category === "model")?.category ?? "model";

  return (
    <>
      <MessageActionRow
        text={text}
        actions={[
          ...(checkpoint === null
            ? []
            : [{
                label: "Edit and rewind to this message",
                icon: Undo2,
                run: () => {
                  setRestoreFiles(true);
                  setRewinding(true);
                },
              }]),
          ...(thinking.kind === "unsupported"
            ? []
            : [{
                label:
                  thinking.kind === "higher"
                    ? `Retry with ${thinking.level.label} thinking`
                    : "Already at the highest thinking level",
                icon: Brain,
                disabled: thinking.kind !== "higher",
                run: () => {
                  if (thinking.kind === "higher") void retryWithHigherThinking(threadId, entryIndex, text, config);
                },
              }]),
          {
            label: "Retry this turn, or with another model…",
            icon: RefreshCw,
            choices: [
              { label: "Retry this turn", run: () => void retryTurn(threadId, entryIndex, text) },
              ...otherModels(config).map((model, index) => ({
                label: model.label,
                apart: index === 0,
                run: () => void retryWithModel(threadId, entryIndex, text, modelCategory, model),
              })),
            ],
          },
          { label: "Fork the session from here", icon: GitBranch, run: () => void forkFrom(threadId, entryIndex) },
        ]}
      />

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
    </>
  );
}
