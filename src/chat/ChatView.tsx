import { useDeferredValue, useMemo } from "react";

import { Composer } from "@/composer/Composer";
import { TOUCH_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { useScreenAwake } from "@/hooks/useScreenAwake";
import type { Entry } from "@/protocol/Entry";
import { pendingFor, usePendingSends } from "@/runtime/pendingSends";
import { hostOffline, useAppStore } from "@/runtime/store";

import { cn } from "@/lib/utils";
import { Reveal } from "@/ui/reveal";

import { COLUMN, GUTTER } from "./column";
import { suggestionsFromEntries } from "./markdown/suggestions.logic";
import { turnIsRunning } from "./timeline/status.logic";
import { ChatTimeline } from "./timeline/ChatTimeline";
import { SessionProgress } from "./dock/ProgressDock";
import { QueueDock } from "./dock/QueueDock";
import { SuggestionsDock } from "./dock/SuggestionsDock";

const EMPTY_ENTRIES: Entry[] = [];

/**
 * One session's pane: the conversation, then what the message box needs to say before it can be typed in — a
 * question the agent is blocked on, and the messages still waiting their turn — then the message box itself.
 *
 * The old app docked the question card *inside* the message box and the queue tray directly above it; both sit in
 * the same 840px column here so the strip above the composer reads as one thing.
 */
export function ChatView({ threadId }: { threadId: string }) {
  const state = useAppStore((store) => store.details[threadId]?.state) ?? null;
  const entries = useAppStore((store) => store.details[threadId]?.entries) ?? EMPTY_ENTRIES;
  const status = useAppStore((store) => store.threads[threadId]?.status);
  const offline = useAppStore((store) => {
    const hostId = store.threadHosts[threadId] ?? store.primaryHostId;
    if (hostId === null) return false;
    const env = store.environments[hostId];
    if (env !== undefined) return hostOffline(env.status);
    return store.remoteHosts[hostId]?.liveVia === undefined;
  });
  const pendingSends = usePendingSends(pendingFor(threadId));
  const busy = turnIsRunning(status, state?.turnStartedAt);
  const queued = state?.queued.filter((message) => !busy || message.origin?.kind !== "steer") ?? [];
  const hasPendingRequest = (state?.pending.length ?? 0) > 0;
  const suggestions = useMemo(
    () => (busy || offline || queued.length > 0 || hasPendingRequest || pendingSends.length > 0 ? [] : suggestionsFromEntries(entries)),
    [busy, offline, queued.length, hasPendingRequest, pendingSends.length, entries],
  );
  // On a phone the pane shows at once and the conversation just after, in a render that yields: building every visible
  // message is the slowest part of opening a session, and in the tap itself it would hold the whole app still. A session
  // with nothing but what was just sent has no such cost, and shows it from the first frame. A computer builds it fast
  // enough that the empty pane in between would only be a flash.
  const phone = useMediaQuery(TOUCH_QUERY);
  const showTimeline = useDeferredValue(true, !phone || (entries.length === 0 && pendingSends.length > 0));
  // A phone stays lit while the open session works, so its turn can be watched through.
  useScreenAwake(status === "working");

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {showTimeline ? <ChatTimeline threadId={threadId} /> : <div className="min-h-0 flex-1" />}
      <Reveal>{queued.length > 0 ? (
        <div className={cn("shrink-0", GUTTER)}>
          <div className={cn("flex flex-col gap-1.5 pb-1.5", COLUMN)}>
            {/* The old app's order: the queue's chip and tray, then the question card, then where you type. */}
            <QueueDock threadId={threadId} queued={queued} running={busy} />
          </div>
        </div>
      ) : null}</Reveal>
      <Reveal>{suggestions.length > 0 ? (
        <div className={cn("shrink-0 pb-1.5", GUTTER)}>
          <div className={COLUMN}>
            <SuggestionsDock threadId={threadId} suggestions={suggestions} />
          </div>
        </div>
      ) : null}</Reveal>
      {!offline && <SessionProgress key={threadId} threadId={threadId} state={state} />}
      <div className="shrink-0">
        <Composer threadId={threadId} />
      </div>
    </div>
  );
}
