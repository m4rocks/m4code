import { Ellipsis, PanelRight, Power, ScanSearch, ScrollText, Square } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { Button } from "@/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";

import { compactThread, interruptTurn, renameThread, reviewThread, stopAgent } from "./actions";
import { formatElapsed, statusIsBusy, statusLabel } from "./format.logic";
import { useElapsed } from "./useElapsed";

/**
 * The bar above the conversation: the session's name, which agent answers it, how it is doing and how full its
 * context is, with the actions that act on the whole session rather than on one message.
 */

function harnessDot(harness: Harness): string {
  switch (harness) {
    case "claude":
      return "bg-harness-claude";
    case "codex":
      return "bg-harness-codex";
    case "antigravity":
      return "bg-harness-antigravity";
    default:
      return "bg-state-neutral";
  }
}

function statusDot(status: ThreadStatus): string {
  switch (status) {
    case "working":
    case "starting":
      return "bg-busy";
    case "needsYou":
      return "bg-warning";
    case "failed":
      return "bg-destructive";
    case "limited":
      return "bg-info";
    default:
      return "bg-state-neutral";
  }
}

function statusTone(status: ThreadStatus): string {
  switch (status) {
    case "working":
    case "starting":
      return "text-busy";
    case "needsYou":
      return "text-warning";
    case "failed":
      return "text-destructive";
    case "limited":
      return "text-info";
    default:
      return "text-muted-foreground";
  }
}

function StatusPill({ status, reason }: { status: ThreadStatus; reason: string | null }) {
  return (
    <span
      title={reason ?? statusLabel(status)}
      className="flex shrink-0 items-center gap-1 text-xs whitespace-nowrap"
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          statusDot(status),
          (status === "working" || status === "starting") && "animate-pulse",
        )}
        aria-hidden
      />
      <span className={statusTone(status)}>{statusLabel(status)}</span>
    </span>
  );
}


function TitleEditor({
  threadId,
  title,
  onDone,
}: {
  threadId: string;
  title: string;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(title);
  const commit = () => {
    const next = draft.trim();
    if (next.length > 0 && next !== title) void renameThread(threadId, next);
    onDone();
  };
  return (
    <input
      autoFocus
      value={draft}
      aria-label="Session title"
      onChange={(event) => setDraft(event.currentTarget.value)}
      onFocus={(event) => event.currentTarget.select()}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
        if (event.key === "Escape") {
          event.preventDefault();
          onDone();
        }
      }}
      className="min-w-0 flex-1 rounded-sm bg-transparent font-serif text-sm text-foreground outline-none ring-1 ring-ring/50 ring-inset focus:ring-ring"
    />
  );
}

export function ChatHeader({ threadId }: { threadId: string }) {
  const thread = useAppStore((state) => state.threads[threadId]);
  const harnesses = useAppStore((state) => state.harnesses);
  const state = useAppStore((state) => state.details[threadId]?.state ?? null);
  const rightOpen = useShellLayout((layout) => layout.rightOpen);
  const toggleRight = useShellLayout((layout) => layout.toggleRight);
  const [renaming, setRenaming] = useState(false);
  const elapsed = useElapsed(state?.turnStartedAt ?? null);

  if (!thread) {
    return <div className="h-9 shrink-0 border-b border-border/60" aria-hidden />;
  }

  const harnessName =
    harnesses.find((info) => info.harness === thread.harness)?.name ?? thread.harness;
  const busy = statusIsBusy(thread.status);

  return (
    <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-3">
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        {renaming ? (
          <TitleEditor threadId={threadId} title={thread.title} onDone={() => setRenaming(false)} />
        ) : (
          <button
            type="button"
            onDoubleClick={() => setRenaming(true)}
            onKeyDown={(event) => {
              if (event.key === "F2") {
                event.preventDefault();
                setRenaming(true);
              }
            }}
            title="Double-click to rename this session"
            aria-label={`${thread.title}, double-click to rename`}
            className="min-w-0 truncate rounded-sm text-left font-serif text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {thread.title}
          </button>
        )}
        {thread.model ? (
          <span className="min-w-0 truncate font-mono text-xs text-subtle-foreground">
            {thread.model}
          </span>
        ) : null}
      </div>

      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span className={cn("size-1.5 rounded-full", harnessDot(thread.harness))} aria-hidden />
        {harnessName}
      </span>

      <StatusPill status={thread.status} reason={thread.statusReason} />
      {busy && elapsed !== null ? (
        <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
          {formatElapsed(elapsed)}
        </span>
      ) : null}

      <div className="flex shrink-0 items-center gap-0.5">
        {busy ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Interrupt the turn"
            title="Interrupt the turn"
            onClick={() => void interruptTurn(threadId)}
            className="text-muted-foreground hover:text-foreground"
          >
            <Square />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Start a review of this session"
          title="Review this session"
          onClick={() => void reviewThread(threadId)}
          className="text-muted-foreground hover:text-foreground"
        >
          <ScanSearch />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={rightOpen ? "Hide the context panel" : "Show the context panel"}
          aria-pressed={rightOpen}
          title={rightOpen ? "Hide the context panel" : "Show the context panel"}
          onClick={toggleRight}
          className={cn(
            "text-muted-foreground transition-colors hover:text-foreground",
            rightOpen && "text-foreground",
          )}
        >
          <PanelRight />
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="More session actions"
              title="More session actions"
              className="text-muted-foreground hover:text-foreground"
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={() => void compactThread(threadId)}>
              <ScrollText />
              Compact conversation
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void stopAgent(threadId)}>
              <Power />
              Stop agent
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
