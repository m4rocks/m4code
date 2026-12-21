import { CircleAlert, Clock, Gauge, RefreshCw, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { continueFreshThread, retryTurn } from "@/chat/actions";
import { userPrompt } from "@/chat/timeline/timeline.logic";
import { cn } from "@/lib/utils";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { readSetting } from "@/settings/settings.logic";
import { Button } from "@/ui/button";

import { statusNotice } from "./notices.logic";

const TONE_ICON = {
  muted: "text-subtle-foreground",
  warning: "text-warning",
  error: "text-destructive",
} as const;

/**
 * One line along the top of the message box, about what the next message will meet: a staged handoff, a spent usage
 * window, a failed turn, files still uploading. Every such line uses this, so they stack the same way.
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
  /** The whole line, for when it does not fit. */
  title?: string;
}) {
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-t-[14px] bg-card-header/70 px-3.5 py-1.5 text-[12.5px] text-muted-foreground"
    >
      <span aria-hidden className={cn("flex shrink-0 items-center [&_svg]:size-3.5", TONE_ICON[tone])}>
        {icon}
      </span>
      <span className="min-w-0 flex-1 break-words sm:truncate" title={title}>
        {children}
      </span>
      {action}
      {onDismiss ? (
        <button
          type="button"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={onDismiss}
          className="flex size-5 shrink-0 items-center justify-center rounded-md text-subtle-foreground transition-colors hover:bg-row-hover hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/** A small text button for a notice's one action. */
function NoticeAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] text-foreground transition-colors hover:bg-row-hover [&_svg]:size-3"
    >
      {children}
    </button>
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
          variant="outline"
          size="xs"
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
export function SessionStatusNotice({ thread }: { thread: ThreadSummary | undefined }) {
  const entries = useAppStore((store) => (thread ? store.details[thread.id]?.entries : undefined));
  const settings = useAppStore((store) => store.settings);
  const harnesses = useAppStore((store) => store.harnesses);
  const policy = (readSetting(settings, "limit_policy") as LimitPolicy | null) ?? { kind: "pause" };
  const notice = statusNotice(
    thread,
    policy,
    (harness) => harnesses.find((info) => info.harness === harness)?.name ?? harness,
  );
  if (notice === null || thread === undefined) return null;

  const prompt = entries && entries.length > 0 ? userPrompt(entries, entries.length - 1) : null;
  const retry =
    prompt !== null ? (
      <NoticeAction onClick={() => void retryTurn(thread.id, prompt.index, prompt.text)}>
        <RefreshCw aria-hidden />
        Retry
      </NoticeAction>
    ) : undefined;

  if (notice.kind === "limited") {
    return (
      <ComposerNotice
        icon={<Gauge />}
        tone="warning"
        action={retry}
        title={`${notice.reason} · ${notice.behavior}`}
      >
        <span className="font-medium text-foreground">{notice.reason}</span>
        <span className="text-subtle-foreground"> · {notice.behavior}</span>
      </ComposerNotice>
    );
  }
  return (
    <ComposerNotice icon={<CircleAlert />} tone="error" action={retry} title={notice.reason}>
      <span className="text-foreground">{notice.reason}</span>
    </ComposerNotice>
  );
}
