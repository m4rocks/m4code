import {
  ArrowLeftRight,
  Bot,
  CircleAlert,
  CircleStop,
  CornerDownRight,
  Gauge,
  Info,
  Minimize2,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { Bubble, BubbleContent } from "@/ui/bubble";
import { Message, MessageContent, MessageFooter as MessageFoot, MessageHeader } from "@/ui/message";
import { Spinner } from "@/ui/spinner";

import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { EntryNote } from "./EntryNote";
import { AgentMessageActions, UserMessageActions } from "../message/MessageActions";
import { shownText } from "../message/retry.logic";
import { keepLineBreaks } from "../markdown/markdown.logic";
import { stripSuggestionsFences } from "../markdown/suggestions.logic";
import { NoticeCard } from "./NoticeCard";
import { classifyNotice, type NoticeKindKey } from "./notice.logic";
import type { TimelineRow } from "./timeline.logic";

/**
 * The rows of the conversation that are not steps: what the user said, what the agent answered, the notices in
 * between, and a subagent's report. Messages are shadcn's AI Elements (`Message`, `Bubble`): the user's words in a
 * muted bubble at the right, under the note that says how they arrived when not from the composer; the agent's
 * answer as plain markdown at the left. Each keeps its time and actions in the footer under it,
 * shown on hover. A notice is centered between hairlines, a report a trace line, and a worktree boundary draws nothing.
 */

const SAME_DAY_TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const OTHER_DAY_TIME = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const FULL_DATE_TIME = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatMessageTimestamp(timestamp: number): { label: string; full: string; iso: string } {
  const date = new Date(timestamp);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return {
    label: sameDay ? SAME_DAY_TIME.format(date) : OTHER_DAY_TIME.format(date),
    full: FULL_DATE_TIME.format(date),
    iso: date.toISOString(),
  };
}

function MessageTimestamp({ timestamp }: { timestamp?: number | null }) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const formatted = formatMessageTimestamp(timestamp);
  return (
    <time
      dateTime={formatted.iso}
      title={formatted.full}
      className="select-none text-[12.5px] tabular-nums text-subtle-foreground/80"
    >
      {formatted.label}
    </time>
  );
}

/**
 * The time and the actions under a message: always visible on mobile (where there is no hover), and on desktop shown
 * while the message is hovered or focused (or one of its menus is open). An answer keeps them at its bottom left, time
 * first; the user's own message mirrors that at the right.
 */
function MessageFooter({
  timestamp,
  side,
  children,
}: {
  timestamp?: number | null;
  side: "start" | "end";
  children: ReactNode;
}) {
  return (
    <MessageFoot
      className={cn(
        // No fade: an opacity transition under a fast pointer is what WebKitGTK redrew wrongly, blanking the row.
        "flex-wrap gap-[8px] px-[2px] font-normal opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 md:has-[[data-state=open]]:opacity-100",
        side === "end" ? "flex-row-reverse" : "flex-row",
      )}
    >
      <MessageTimestamp timestamp={timestamp} />
      {children}
    </MessageFoot>
  );
}

export function UserMessageRow({
  threadId,
  row,
  checkpoints,
  config,
  readOnly = false,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "user" }>;
  checkpoints: Checkpoint[];
  config: ConfigOption[];
  readOnly?: boolean;
}) {
  const shown = shownText(row.text, row.origin);
  const text = shown.trim();
  return (
    <Message align="end" className="group">
      <MessageContent className="gap-2">
        {row.origin ? (
          <MessageHeader className="px-1 font-normal">
            <EntryNote origin={row.origin} />
            {row.pending && row.origin.kind === "steer" ? " \u00b7 Waiting for agent to read" : null}
          </MessageHeader>
        ) : null}
        {text.length === 0 ? null : (
          <Bubble align="end" variant="muted">
            <BubbleContent className="rounded-2xl px-4 py-2.5">
              <ChatMarkdown text={keepLineBreaks(shown)} sentIn={threadId} />
            </BubbleContent>
          </Bubble>
        )}
        {readOnly ? null : (
          <MessageFooter timestamp={row.timestamp} side="end">
            <UserMessageActions
              threadId={threadId}
              entryIndex={row.pending ? null : row.index}
              text={shown}
              checkpoints={checkpoints}
              config={config}
            />
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  );
}

export function AgentMessageRow({
  streaming = false,
  threadId,
  row,
  prompt = null,
  config = [],
  readOnly = false,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "agent" }>;
  streaming?: boolean;
  prompt?: string | null;
  config?: ConfigOption[];
  readOnly?: boolean;
}) {
  const visibleText = stripSuggestionsFences(row.text);
  return (
    <Message className="group">
      <MessageContent className="gap-2 px-[2px]">
      <ChatMarkdown text={visibleText} streaming={streaming} />
      {visibleText.trim().length === 0 || readOnly ? null : (
        <MessageFooter timestamp={row.timestamp} side="start">
          <AgentMessageActions
            threadId={threadId}
            entryIndex={row.index}
            text={visibleText}
            prompt={prompt}
            config={config}
          />
        </MessageFooter>
      )}
      </MessageContent>
    </Message>
  );
}

function NoticeIcon({ kind, active }: { kind: NoticeKindKey; active: boolean }) {
  if (active) return <Spinner className="size-3.5" />;
  switch (kind) {
    case "error":
      return <CircleAlert className="size-3.5" />;
    case "handoff":
      return <ArrowLeftRight className="size-3.5" />;
    case "compaction":
      return <Minimize2 className="size-3.5" />;
    case "fresh":
      return <CornerDownRight className="size-3.5" />;
    case "limit":
      return <Gauge className="size-3.5" />;
    case "stopped":
      return <CircleStop className="size-3.5" />;
    case "subagent":
      return <Bot className="size-3.5" />;
    case "info":
      return <Info className="size-3.5" />;
  }
}

export function NoticeRow({ row }: { row: Extract<TimelineRow, { kind: "notice" }> }) {
  const appearance = classifyNotice(row);
  return (
    <NoticeCard
      icon={<NoticeIcon kind={appearance.kind} active={appearance.active} />}
      tone={appearance.tone}
      description={row.text}
    />
  );
}
