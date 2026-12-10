import { Bot, Link as LinkIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { getPlatform } from "@/platform";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { useSelection } from "@/runtime/selection";

import { ChatMarkdown } from "./ChatMarkdown";
import { EntryNote } from "./EntryNote";
import { AgentMessageActions, UserMessageActions } from "./MessageActions";
import { extractCitations, keepLineBreaks } from "./markdown.logic";
import { reportLine, reportState } from "./report.logic";
import type { TimelineRow } from "./timeline.logic";
import {
  TraceBadge,
  TraceChevron,
  TraceContent,
  TraceLeading,
  TraceLine,
  TraceTitle,
} from "./Trace";

/**
 * The rows of the conversation that are not steps: what the user said, what the agent answered, the notices in
 * between, and a subagent's report. The old app's shapes — a full-width bordered bubble for the user, plain
 * markdown for the agent with a citation row and a copy button, a bordered pill for a notice, a trace line for a
 * report, and nothing at all for a worktree boundary.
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
    <div
      className={cn(
        // No fade: an opacity transition under a fast pointer is what WebKitGTK redrew wrongly, blanking the row.
        "flex min-w-0 items-center gap-[8px] px-[2px] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[data-state=open]]:opacity-100",
        side === "end" ? "flex-row-reverse" : "flex-row",
      )}
    >
      <MessageTimestamp timestamp={timestamp} />
      {children}
    </div>
  );
}

export function UserMessageRow({
  threadId,
  row,
  checkpoints,
  config,
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "user" }>;
  checkpoints: Checkpoint[];
  config: ConfigOption[];
}) {
  const text = row.text.trim();
  return (
    <div className="group flex min-w-0 flex-col gap-[4px]">
      {row.origin ? <EntryNote origin={row.origin} /> : null}
      {text.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-[6px] rounded-[12px] border border-panel-border bg-row-active px-[14px] py-[10px]">
          <ChatMarkdown text={keepLineBreaks(row.text)} />
        </div>
      )}
      {/* A message the host has not taken yet has no place in the conversation to rewind or fork from. */}
      {row.pending ? null : <MessageFooter timestamp={row.timestamp} side="end">
        <UserMessageActions
          threadId={threadId}
          entryIndex={row.index}
          text={row.text}
          checkpoints={checkpoints}
          config={config}
        />
      </MessageFooter>}
    </div>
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
          className="flex items-center gap-[4px] rounded-[5px] border border-panel-border bg-card px-[6px] py-[2px] text-[12px] text-muted-foreground transition-colors hover:border-ring hover:bg-accent hover:text-foreground"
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
}: {
  threadId: string;
  row: Extract<TimelineRow, { kind: "agent" }>;
  prompt?: string | null;
  config?: ConfigOption[];
}) {
  return (
    <div className="group flex min-w-0 flex-col gap-[6px] px-[2px]">
      <ChatMarkdown text={row.text} />
      <CitationsRow text={row.text} />
      {row.text.trim().length === 0 ? null : (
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
    </div>
  );
}

export function NoticeRow({ row }: { row: Extract<TimelineRow, { kind: "notice" }> }) {
  return (
    <div
      role="note"
      className={cn(
        "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border px-[10px] py-[6px] text-[13px] leading-[1.5]",
        row.error
          ? "border-destructive-subtle-border bg-destructive-subtle text-destructive"
          : "border-panel-border bg-background text-muted-foreground",
      )}
    >
      <span className="min-w-0 flex-1">{row.text}</span>
    </div>
  );
}

/** The harness a report came from, in the colour the rest of the app gives that agent. */
function HarnessMark({ harness }: { harness: string }) {
  const tone =
    harness === "claude"
      ? "text-harness-claude"
      : harness === "codex"
        ? "text-harness-codex"
        : harness === "antigravity"
          ? "text-harness-antigravity"
          : "text-muted-foreground";
  return <Bot className={cn("size-[13px]", tone)} aria-hidden />;
}

/**
 * A subagent's report, which the host writes into the parent's conversation as a user entry. The old app read it
 * back and drew a step: the child harness, its title, how the child's turn ended, an "Open" chip for the child
 * session, and the report itself behind the chevron.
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
  const state = reportState(row.report.state);
  return (
    <div className="flex min-w-0 flex-col">
      <TraceLine open={open} onToggle={onToggle} label={`${reportLine(row.report)}, show the report`}>
        <TraceLeading>
          <HarnessMark harness={row.report.harness} />
        </TraceLeading>
        <TraceTitle
          className={cn(
            "overflow-hidden text-ellipsis whitespace-nowrap",
            open ? "text-muted-foreground" : "text-subtle-foreground",
          )}
        >
          {row.report.title}
        </TraceTitle>
        <TraceBadge tone={state.tone}>{state.label}</TraceBadge>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            useSelection.getState().select(row.report.id);
          }}
          className="shrink-0 rounded-[4px] border border-panel-border bg-card px-[5px] py-[1px] text-[12px] whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          Open
        </button>
        <TraceChevron open={open} />
      </TraceLine>
      {open ? (
        <TraceContent>
          <div className="py-[2px] text-[13px] text-foreground">
            <ChatMarkdown text={row.report.body} className="text-[13px]" />
          </div>
        </TraceContent>
      ) : null}
    </div>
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
