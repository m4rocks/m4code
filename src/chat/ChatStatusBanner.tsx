import { CircleAlert, RefreshCw } from "lucide-react";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import { retryTurn } from "./actions";
import { userPromptText } from "./timeline/timeline.logic";

/**
 * Why the session is not answering, and the one thing to do about it. Drawn as the old app's `notice` pill at the
 * end of the conversation: a failed or limited session offers the turn again; another model is picked in the composer. A closed session
 * gets nothing, since the next message starts its agent again.
 */
export function ChatStatusBanner({ thread }: { thread: ThreadSummary }) {
  const entries = useAppStore((state) => state.details[thread.id]?.entries ?? null);

  if (thread.status !== "failed" && thread.status !== "limited") {
    return null;
  }

  const failed = thread.status === "failed";
  const prompt = entries && entries.length > 0 ? userPromptText(entries, entries.length - 1) : null;
  return (
    <div
      role="status"
      className={
        failed
          ? "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border border-destructive-subtle-border bg-destructive-subtle px-[10px] py-[6px] text-[13px] leading-[1.5] text-destructive"
          : "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border border-notice-border bg-notice px-[10px] py-[6px] text-[13px] leading-[1.5] text-warning"
      }
    >
      <CircleAlert className="size-[13.5px] shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="font-medium">
          {failed ? "The turn failed" : "The usage limit was reached"}
        </span>
        {thread.statusReason ? ` — ${thread.statusReason}` : null}
      </span>
      <span className="flex shrink-0 items-center gap-[6px]">
        {prompt !== null ? (
          <Button
            type="button"
            size="xs"
            variant={failed ? "outline" : "secondary"}
            onClick={() => void retryTurn(thread.id, prompt)}
          >
            <RefreshCw aria-hidden />
            Retry session
          </Button>
        ) : null}
      </span>
    </div>
  );
}
