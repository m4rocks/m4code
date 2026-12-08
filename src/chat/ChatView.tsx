import { Composer } from "@/composer/Composer";
import { useAppStore } from "@/runtime/store";

import { ChatHeader } from "./ChatHeader";
import { ChatStatusBanner } from "./ChatStatusBanner";
import { ChatTimeline } from "./ChatTimeline";
import { QueuedMessages } from "./QueuedMessages";

/**
 * One session: its header, why it WOULD be stuck if it is, the conversation, the messages still waiting and the
 * composer pinned at the bottom.
 */
export function ChatView({ threadId }: { threadId: string }) {
  const thread = useAppStore((state) => state.threads[threadId]);
  const queued = useAppStore((state) => state.details[threadId]?.state?.queued) ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <ChatHeader threadId={threadId} />
      {thread ? <ChatStatusBanner thread={thread} /> : null}
      <ChatTimeline threadId={threadId} />
      <div className="shrink-0">
        <QueuedMessages threadId={threadId} queued={queued} />
        <Composer threadId={threadId} />
      </div>
    </div>
  );
}
