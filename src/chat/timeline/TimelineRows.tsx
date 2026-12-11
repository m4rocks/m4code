import {
  ArrowLeftRight,
  Bot,
  ChevronDown,
  CircleAlert,
  CircleStop,
  CornerDownRight,
  Gauge,
  Info,
  Link as LinkIcon,
  Minimize2,
} from "lucide-react";
import type { ReactNode } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { cn } from "@/lib/utils";
import { getPlatform } from "@/platform";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { subagentCurrentStep } from "@/subagent/subagent.logic";
import { Bubble, BubbleContent } from "@/ui/bubble";
import { Message, MessageContent, MessageFooter as MessageFoot, MessageHeader } from "@/ui/message";
import { Spinner } from "@/ui/spinner";

import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { EntryNote } from "./EntryNote";
import { AgentMessageActions, UserMessageActions } from "../message/MessageActions";
import { extractCitations, keepLineBreaks } from "../markdown/markdown.logic";
import { NoticeCard } from "./NoticeCard";
import { classifyNotice, harnessOf, type NoticeKindKey } from "./notice.logic";
import { reportLine, reportState } from "./report.logic";
import type { TimelineRow } from "./timeline.logic";

/**
 * The rows of the conversation that are not steps: what the user said, what the agent answered, the notices in
 * between, and a subagent's report. Messages are shadcn's AI Elements (`Message`, `Bubble`): the user's words in a
 * muted bubble at the right, under the note that says how they arrived when not from the composer; the agent's
 * answer as plain markdown at the left with a citation row. Each keeps its time and actions in the footer under it,
 * shown on hover. A notice is a bordered pill, a report a trace line, and a worktree boundary draws nothing.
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
      className="select-none text-[12px] tabular-nums text-subtle-foreground/80"
    >
      {formatted.label}
    </time>
  );
}

/**
 * The time and the actions under a message, shown only while the message is hovered or focused (or one of its menus
 * is open). An answer keeps them at its bottom left, time first; the user's own message mirrors that at the right.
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
        "gap-[8px] px-[2px] font-normal opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[data-state=open]]:opacity-100",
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
  const text = row.text.trim();
  return (
    <Message align="end" className="group">
      <MessageContent className="gap-2">
        {row.origin ? (
          <MessageHeader className="px-1 font-normal">
            <EntryNote origin={row.origin} />
          </MessageHeader>
        ) : null}
        {text.length === 0 ? null : (
          <Bubble align="end" variant="muted">
            <BubbleContent className="rounded-2xl px-4 py-2.5">
              <ChatMarkdown text={keepLineBreaks(row.text)} sentIn={threadId} />
            </BubbleContent>
          </Bubble>
        )}
      {/* A message the host has not taken yet has no place in the conversation to rewind or fork from. */}
      {row.pending || readOnly ? null : <MessageFooter timestamp={row.timestamp} side="end">
        <UserMessageActions
          threadId={threadId}
          entryIndex={row.index}
          text={row.text}
          checkpoints={checkpoints}
          config={config}
        />
      </MessageFooter>}
      </MessageContent>
    </Message>
  );
}

/** The pages an answer links to: one chip per host, opening the address the way a link in the text would. */
function CitationsRow({ text }: { text: string }) {
  const citations = extractCitations(text);
  if (citations.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-[5px] pt-[6px]">
      {citations.map((citation) => (
        <button
          key={citation.url}
          type="button"
          title={citation.url}
          onClick={() =>
            void getPlatform()
              .then((platform) => platform.openExternal(citation.url))
              .catch(() => undefined)
          }
          className="flex items-center gap-[4px] h-6 rounded-md border border-panel-border bg-card px-2 text-[12.5px] text-muted-foreground transition-colors hover:border-ring hover:bg-accent hover:text-foreground"
        >
          <LinkIcon className="size-[11.5px] text-subtle-foreground" aria-hidden />
          <span className="max-w-[220px] overflow-hidden text-ellipsis whitespace-nowrap">
            {citation.hostname}
          </span>
        </button>
      ))}
    </div>
  );
}

export function AgentMessageRow({
  threadId,
  row,
  prompt = null,
  config = [],
  readOnly = false,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "agent" }>;
  prompt?: string | null;
  config?: ConfigOption[];
  readOnly?: boolean;
}) {
  return (
    <Message className="group">
      <MessageContent className="gap-2 px-[2px]">
      <ChatMarkdown text={row.text} />
      <CitationsRow text={row.text} />
      {row.text.trim().length === 0 || readOnly ? null : (
        <MessageFooter timestamp={row.timestamp} side="start">
          <AgentMessageActions
            threadId={threadId}
            entryIndex={row.index}
            text={row.text}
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
      // Each harness words its limit message differently, so every one reads the same here.
      description={appearance.kind === "limit" ? "Usage limit hit" : row.text}
    />
  );
}

/** The harness a report came from, drawn with its real provider mark. */
function HarnessMark({ harness }: { harness: string }) {
  const known = harnessOf(harness);
  if (known !== null) return <HarnessLogo harness={known} size={14} />;
  return <Bot className="size-3.5" aria-hidden />;
}

/**
 * A subagent's report, drawn as a visual notice card carrying its harness mark and status badge. Clicking the card
 * opens the read-only subagent split pane beside the conversation; the chevron reveals the report body inline.
 */
export function SubagentReportRow({
  row,
  open,
  onToggle,
}: {
  row: Extract<TimelineRow, { kind: "report" }>;
  open: boolean;
  onToggle: () => void;
}) {
  const childThread = useAppStore((store) => store.threads[row.report.id]);
  const childDetail = useAppStore((store) => store.details[row.report.id]);
  const state = reportState(row.report.state);
  const step = childThread ? subagentCurrentStep(childThread, childDetail) : state.label;
  const knownHarness = harnessOf(row.report.harness);
  const tone = state.tone === "failed" ? "error" : (knownHarness ?? "info");
  const openPane = () => useShellLayout.getState().openSplit({ kind: "subagent", threadId: row.report.id });

  return (
    <NoticeCard
      icon={<HarnessMark harness={row.report.harness} />}
      tone={tone}
      title={row.report.title}
      description={step}
      onClick={openPane}
      clickLabel={`Inspect ${row.report.title} in subagent pane`}
      action={
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${reportLine(row.report)}, ${open ? "hide" : "show"} the report`}
          title={open ? "Hide report" : "Show report"}
          onClick={onToggle}
          className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      }
    >
      {open ? <ChatMarkdown text={row.report.body} className="text-[13px]" /> : null}
    </NoticeCard>
  );
}

/**
 * A worktree switch. The old app drew nothing here at all: the user's next bubble already says the conversation
 * moved, and a rule with a label in it would be one more thing between two messages.
 */
export function BoundaryRow({ row }: { row: Extract<TimelineRow, { kind: "boundary" }> }) {
  void row;
  return null;
}
