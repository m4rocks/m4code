import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeftRight,
  Bot,
  CircleAlert,
  CircleStop,
  CornerDownRight,
  Gauge,
  Info,
  Minimize2,
  type LucideIcon,
} from "lucide-react";
import { useMemo, type ReactNode } from "react";

import { imagesOf } from "@/composer/sentImages";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { Bubble, BubbleContent } from "@/ui/bubble";
import { Message, MessageContent, MessageFooter as MessageFoot, MessageHeader } from "@/ui/message";
import { Spinner } from "@/ui/spinner";

import { SettledCard } from "../dock/PendingRequests";
import { parseAnswerMessage } from "../dock/resolvedRequests";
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

function formatMessageTimestamp(timestamp: number): { label: string; full: string; iso: string } {
  const date = new Date(timestamp);
  const sameDay = date.toDateString() === new Date().toDateString();
  return {
    label: sameDay ? SAME_DAY_TIME.format(date) : OTHER_DAY_TIME.format(date),
    full: FULL_DATE_TIME.format(date),
    iso: date.toISOString(),
  };
}

/** When a message or a subagent's notice came; nothing for a time the host never sent. */
export function MessageTimestamp({ timestamp, className }: { timestamp?: number | null; className?: string }) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const formatted = formatMessageTimestamp(timestamp);
  return (
    <time
      dateTime={formatted.iso}
      title={formatted.full}
      className={cn("select-none text-xs tabular-nums text-subtle-foreground/80", className)}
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
        "flex-wrap gap-2 px-0 font-normal opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 md:has-[[data-state=open]]:opacity-100",
        side === "end" ? "flex-row-reverse" : "flex-row",
      )}
    >
      <MessageTimestamp timestamp={timestamp} />
      {children}
    </MessageFoot>
  );
}

/** Which pictures the message at `index` went out with; null until the host says, or for a message without any. */
function useSentImages(threadId: string, index: number | null, text: string, sentAt: number | null): Map<string, string> | null {
  const { data } = useQuery({
    // Its text and time too: after a rewind another message can take the same place.
    queryKey: ["sent-images", threadId, index, text, sentAt],
    queryFn: () => api.entryAttachments(threadId, index!),
    enabled: index !== null && text.includes("[image "),
    staleTime: Infinity,
    retry: false,
  });
  return useMemo(() => (data === undefined || data.length === 0 ? null : imagesOf(text, data)), [data, text]);
}

export function UserMessageRow({
  threadId,
  row,
  checkpoints,
  config,
  readOnly,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "user" }>;
  checkpoints: Checkpoint[];
  config: ConfigOption[];
  readOnly: boolean;
}) {
  const shown = shownText(row.text, row.origin);
  const text = shown.trim();
  const images = useSentImages(threadId, row.pending ? null : row.index, shown, row.timestamp ?? null);
  // An answer to a question the agent did not wait on reads as the settled question, not as a quote the user typed.
  const answered = row.origin?.kind === "answer" ? parseAnswerMessage(shown) : null;
  if (answered !== null) {
    return <SettledCard entry={{ id: row.key, kind: "question", outcome: "answered", ...answered }} />;
  }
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
          <Bubble align="end">
            <BubbleContent className="rounded-2xl px-4 py-2.5">
              <ChatMarkdown text={keepLineBreaks(shown)} sentIn={threadId} sentImages={images} />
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
  streaming,
  bare,
  threadId,
  row,
  readOnly,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "agent" }>;
  streaming: boolean;
  /** No time or buttons under it. */
  bare: boolean;
  readOnly: boolean;
}) {
  const visibleText = stripSuggestionsFences(row.text);
  return (
    <Message className="group">
      <MessageContent className="gap-2">
      <ChatMarkdown text={visibleText} streaming={streaming} />
      {visibleText.trim().length === 0 || readOnly || bare ? null : (
        <MessageFooter timestamp={row.timestamp} side="start">
          <AgentMessageActions threadId={threadId} entryIndex={row.index} text={visibleText} />
        </MessageFooter>
      )}
      </MessageContent>
    </Message>
  );
}

const NOTICE_ICONS: Record<NoticeKindKey, LucideIcon> = {
  error: CircleAlert,
  handoff: ArrowLeftRight,
  compaction: Minimize2,
  fresh: CornerDownRight,
  limit: Gauge,
  stopped: CircleStop,
  subagent: Bot,
  info: Info,
};

export function NoticeRow({ row }: { row: Extract<TimelineRow, { kind: "notice" }> }) {
  const { kind, active } = classifyNotice(row);
  const Icon = active ? Spinner : NOTICE_ICONS[kind];
  const icon = <Icon className="size-3.5" />;
  return <NoticeCard icon={icon} kind={kind} text={row.text} />;
}
