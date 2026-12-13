import { Composer } from "@/composer/Composer";
import { useScreenAwake } from "@/hooks/useScreenAwake";
import { useAppStore } from "@/runtime/store";

import { ChatTimeline } from "./timeline/ChatTimeline";
import { PendingRequestCard } from "./dock/PendingRequests";
import { QueueDock } from "./dock/QueueDock";

/**
 * One session's pane: the conversation, then what the message box needs to say before it can be typed in — a
 * question the agent is blocked on, and the messages still waiting their turn — then the message box itself.
 *
 * The old app docked the question card *inside* the message box and the queue tray directly above it; both sit in
 * the same 840px column here so the strip above the composer reads as one thing.
 */
export function ChatView({ threadId }: { threadId: string }) {
  const state = useAppStore((store) => store.details[threadId]?.state) ?? null;
  const pending = state?.pending ?? [];
  const queued = state?.queued ?? [];
  const dock = pending.length > 0 || queued.length > 0;
  // A phone stays lit while the open session works, so its turn can be watched through.
  useScreenAwake(useAppStore((store) => store.threads[threadId]?.status === "working"));

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <ChatTimeline threadId={threadId} />
      {dock ? (
        <div className="shrink-0 px-6">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-[6px] pb-[6px]">
            {/* The old app's order: the queue's chip and tray, then the question card, then where you type. */}
            <QueueDock threadId={threadId} queued={queued} />
            {pending.length > 0 ? (
              <PendingRequestCard threadId={threadId} requests={pending} />
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="shrink-0">
        <Composer threadId={threadId} />
      </div>
    </div>
  );
}
