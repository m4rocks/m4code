import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { ScrollArea } from "@/ui/scroll-area";

import { ChangesSection } from "./ChangesSection";
import { PlanSection } from "./PlanSection";
import { SessionSection } from "./SessionSection";
import { TurnsSection } from "./TurnsSection";
import { UsageSection } from "./UsageSection";

/**
 * The right sidebar's content: the shown session's plan, working tree, turns, usage and settings. With no
 * session selected there is nothing session-shaped to show, so only the harness windows remain.
 */

export function ContextPanelBody() {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const detail = useAppStore((state) => (threadId === null ? undefined : state.details[threadId]));
  const state = detail?.state ?? null;

  return (
    <ScrollArea className="h-full min-h-0">
      <div className="flex flex-col px-1.5 pb-6">
        {thread === undefined ? (
          <UsageSection thread={null} />
        ) : (
          <>
            <PlanSection plan={state?.plan ?? []} />
            <ChangesSection thread={thread} threadStatus={thread.status} />
            <TurnsSection threadId={thread.id} checkpoints={state?.checkpoints ?? []} />
            <UsageSection thread={thread} />
            <SessionSection thread={thread} />
          </>
        )}
      </div>
    </ScrollArea>
  );
}
