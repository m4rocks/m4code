import { ChevronDown, CircleAlert, Clock, Gauge, RefreshCw, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { continueFreshThread, retryTurn } from "@/chat/actions";
import { userPrompt } from "@/chat/timeline/timeline.logic";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { wakeTimeLabel } from "@/sessions/sessionList.logic";
import { readSetting } from "@/settings/settings.logic";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Reveal } from "@/ui/reveal";

import { statusNotice } from "./notices.logic";

const TONE_ICON = {
  muted: "text-subtle-foreground",
  info: "text-info",
  warning: "text-warning",
  error: "text-destructive",
} as const;

/**
 * A line along the top of the message box, about what the next message will meet: a staged handoff, a spent usage
 * window, a failed turn, files still uploading. Every such line uses this, so they stack and fold the same way.
 */
export function ComposerNotice({
  icon,
  tone = "muted",
  children,
  action,
  onDismiss,
  dismissLabel,
  title,
}: {
  icon: ReactNode;
  tone?: keyof typeof TONE_ICON;
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  /** More than the line says, on hover. */
  title?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        // Each has a hairline above it; `ComposerNotices` cuts off the topmost one.
        "grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 gap-y-2 bg-card-header/70 px-3 py-2 md:px-4 text-2sm text-muted-foreground border-t border-foreground/6",
        // Where the box is tight the words get its whole width, and what to do about them goes on a line of its own.
        "tight:grid-cols-[auto_minmax(0,1fr)_auto] tight:items-start tight:py-3",
      )}
    >
      <span aria-hidden className={cn("flex h-5 shrink-0 items-center [&_svg]:size-3.5 tight:[&_svg]:size-4", TONE_ICON[tone])}>
        {icon}
      </span>
      <span className="col-start-2 min-w-0 leading-5 text-pretty break-words tight:text-sm" title={title}>
        {children}
      </span>
      {action ? <span className={cn("col-start-3 flex flex-wrap items-center gap-2 tight:col-span-full tight:col-start-2 tight:row-start-2 tight:[&_[data-slot=button]]:px-3", onDismiss === undefined && "col-end-5")}>{action}</span> : null}
      {onDismiss ? (
        <button
          type="button"
          data-touch="off"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={onDismiss}
          // Drawn small so a one-line notice stays one line tall; pressed anywhere in a finger's reach of it.
          className="relative col-start-4 flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors after:absolute after:-inset-2.5 hover:bg-row-hover hover:text-foreground tight:col-start-3 tight:row-start-1"
        >
          <X className="size-3.5 tight:size-4" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The notices along the box's top edge, as one block rounded with it. Any of them can be opening, closing or not there,
 * so the block itself clips its corners and the first line's hairline rather than asking which comes first.
 */
export function ComposerNotices({ children }: { children: ReactNode }) {
  return (
    <div data-composer-notices className="overflow-hidden rounded-t-xl">
      <div className="-mt-px">{children}</div>
    </div>
  );
}

/** Dismissible notice when the host estimates the prompt cache expired, with a 1-click fresh CTA on large contexts. */
export function CacheExpiredNotice({
  threadId,
  usedTokens,
  coldPivot,
  onDismiss,
}: {
  threadId: string | null;
  usedTokens: number;
  coldPivot: boolean;
  onDismiss: () => void;
}) {
  const [continuing, setContinuing] = useState(false);
  const showFresh = threadId !== null && coldPivot;
  return (
    <ComposerNotice
      icon={<Clock />}
      tone="warning"
      onDismiss={onDismiss}
      dismissLabel="Dismiss cache notice"
      action={showFresh ? (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled={continuing}
          onClick={() => {
            setContinuing(true);
            void continueFreshThread(threadId).finally(() => setContinuing(false));
          }}
        >
          {continuing ? "Starting…" : "Continue fresh"}
        </Button>
      ) : undefined}
    >
      {showFresh
        ? `Prompt cache expired (~${Math.round(usedTokens / 1000)}k tokens) — next turn will re-read full context.`
        : "The prompt cache may have expired. Your next message may cost more."}
    </ComposerNotice>
  );
}

/**
 * Why a failed or limited session is not answering and, for a limit, what m4code does about it under the Usage
 * limits setting. The conversation keeps the provider's message as a notice; this says what happens next.
 */
export function SessionStatusNotice({ thread, offer = null, others = [] }: {
  thread: ThreadSummary | undefined;
  /** Another agent with room left, for a session stopped at its limit: one notice holds the problem and the way on. */
  offer?: { name: string; room: string | null; reason: string; onSwitch: () => void } | null;
  /** Every other agent the session can go to, with how full its tightest window is. */
  others?: { name: string; room: string | null; onSwitch: () => void }[];
}) {
  // The entries are only read for the retry prompt on a failed or limited turn; subscribing to them otherwise
  // re-renders this notice on every streamed token.
  const entries = useAppStore((store) =>
    thread && (thread.status === "failed" || thread.status === "limited") ? store.details[thread.id]?.entries : undefined,
  );
  const settings = useAppStore((store) => store.settings);
  const harnesses = useAppStore((store) => store.harnesses);
  const now = useNow();
  const policy = (readSetting(settings, "limit_policy") as LimitPolicy | null) ?? { kind: "pause" };
  const notice = statusNotice(
    thread,
    policy,
    (harness) => harnesses.find((info) => info.harness === harness)?.name ?? harness,
  );
  if (notice === null || thread === undefined) return <Reveal>{null}</Reveal>;

  const prompt = entries && entries.length > 0 ? userPrompt(entries, entries.length - 1) : null;
  const retry =
    prompt !== null ? (
      <Button type="button" size="compact" variant="secondary" onClick={() => void retryTurn(thread.id, prompt.index, prompt.text)}>
        <RefreshCw aria-hidden />
        Retry
      </Button>
    ) : undefined;

  if (notice.kind === "limited") {
    return (
      <Reveal>
        <ComposerNotice
          icon={<Gauge />}
          tone="warning"
          action={
            <>
              {thread.limitResetsAt !== undefined && policy.kind !== "autoResume" && (
                <Button type="button" size="compact" variant="secondary" onClick={() => {
                  void api.resumeAtReset(thread.id, !thread.resumes).catch((cause: unknown) => toast.error("Could not change that", { description: messageOf(cause) }));
                }}>
                  {thread.resumes ? "Don't carry on" : `Carry on at ${wakeTimeLabel(thread.limitResetsAt, now)}`}
                </Button>
              )}
              {offer !== null && <Button type="button" size="compact" onClick={offer.onSwitch}>Switch to {offer.name}</Button>}
              {(others.length > 0 || prompt !== null) && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" size="compact" variant="secondary" aria-label="More ways to continue">
                      More
                      <ChevronDown aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    {prompt !== null && (
                      <DropdownMenuItem onSelect={() => void retryTurn(thread.id, prompt.index, prompt.text)}>
                        <RefreshCw aria-hidden />
                        Retry now
                      </DropdownMenuItem>
                    )}
                    {others.length > 0 && <p className="px-2 pt-1.5 pb-1 text-xs text-subtle-foreground">Switch to</p>}
                    {others.map((other) => (
                      <DropdownMenuItem key={other.name} onSelect={other.onSwitch}>
                        <span className="flex-1">{other.name}</span>
                        {other.room !== null && <span className="text-xs text-subtle-foreground tabular-nums">{other.room}</span>}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </>
          }
          title={offer?.reason}
        >
          <span className="block font-medium text-foreground">{notice.reason}</span>
          <span className="block">
            {thread.resumes && thread.limitResetsAt !== undefined
              ? `The turn carries on by itself at ${wakeTimeLabel(thread.limitResetsAt, now)}.`
              : offer !== null ? `${offer.name}${offer.room === null ? " can take over" : ` has room: ${offer.room}`}.` : `${notice.behavior}.`}
          </span>
        </ComposerNotice>
      </Reveal>
    );
  }
  return (
    <Reveal>
      <ComposerNotice icon={<CircleAlert />} tone="error" action={retry} title={notice.reason}>
        <span className="text-foreground">{notice.reason}</span>
      </ComposerNotice>
    </Reveal>
  );
}
