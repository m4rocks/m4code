import { Suspense, useDeferredValue, useMemo } from "react";

import { lazyWarm } from "@/lib/warm";
import { useScreenAwake } from "@/hooks/useScreenAwake";
import type { Entry } from "@/protocol/Entry";
import { pendingFor, usePendingSends } from "@/runtime/pendingSends";
import { hostOffline, useAppStore } from "@/runtime/store";

import { suggestionsFromEntries } from "./markdown/suggestions.logic";
import { turnIsRunning } from "./timeline/status.logic";
import { ChatTimeline } from "./timeline/ChatTimeline";
import { QueueDock } from "./dock/QueueDock";
import { SuggestionsDock } from "./dock/SuggestionsDock";

// Load the TipTap composer asynchronously so opening a conversation paints the timeline immediately.
const Composer = lazyWarm(() => import("@/composer/Composer").then((m) => m.Composer));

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
    return env === undefined || hostOffline(env.status);
  });
  const pendingSends = usePendingSends(pendingFor(threadId));
  const busy = turnIsRunning(status, state?.turnStartedAt);
  const queued = state?.queued.filter((message) => !busy || message.origin?.kind !== "steer") ?? [];
  const hasPendingRequest = (state?.pending.length ?? 0) > 0;
  const suggestions = useMemo(
    () => (busy || offline || queued.length > 0 || hasPendingRequest || pendingSends.length > 0 ? [] : suggestionsFromEntries(entries)),
    [busy, offline, queued.length, hasPendingRequest, pendingSends.length, entries],
  );
  // The pane shows at once and the conversation just after, in a render that yields: building every visible message is
  // the slowest part of opening a session, and in the tap itself it would hold the whole app still. A session with
  // nothing but what was just sent has no such cost, and shows it from the first frame.
  const showTimeline = useDeferredValue(true, entries.length === 0 && pendingSends.length > 0);
  // A phone stays lit while the open session works, so its turn can be watched through.
  useScreenAwake(status === "working");

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {showTimeline ? <ChatTimeline threadId={threadId} /> : <div className="min-h-0 flex-1" />}
      {queued.length > 0 ? (
        <div className="shrink-0 px-6">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-[6px] pb-[6px]">
            {/* The old app's order: the queue's chip and tray, then the question card, then where you type. */}
            <QueueDock threadId={threadId} queued={queued} running={busy} />
          </div>
        </div>
      ) : null}
      {suggestions.length > 0 ? (
        <div className="shrink-0 px-3 pb-1.5 md:px-4">
          <div className="mx-auto w-full max-w-3xl">
            <SuggestionsDock threadId={threadId} suggestions={suggestions} />
          </div>
        </div>
      ) : null}
      <div className="shrink-0">
        <Suspense fallback={<div className="h-[92px] shrink-0" />}>
          <Composer threadId={threadId} />
        </Suspense>
      </div>
    </div>
  );
}
