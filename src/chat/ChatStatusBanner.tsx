import { CircleAlert, CircleSlash, RefreshCw } from "lucide-react";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";

import { notifyFailure, retryTurn } from "./actions";
import { userPromptText } from "./timeline.logic";

/**
 * Why the session is not answering, and the one thing to do about it. A failed or limited session offers the
 * turn again or a different agent; a closed one just says the process ended.
 */

export function ChatStatusBanner({ thread }: { thread: ThreadSummary }) {
  const harnesses = useAppStore((state) => state.harnesses);
  const entries = useAppStore((state) => state.details[thread.id]?.entries ?? null);

  if (thread.status !== "failed" && thread.status !== "limited" && thread.status !== "closed") {
    return null;
  }

  const failed = thread.status === "failed";
  const limited = thread.status === "limited";
  const prompt = entries && entries.length > 0 ? userPromptText(entries, entries.length - 1) : null;
  const alternatives = harnesses.filter(
    (info) => info.enabled && info.harness !== thread.harness && info.problem === null,
  );

  const changeHarness = async (harness: HarnessInfo) => {
    try {
      await api.setThreadHarness(thread.id, harness.harness);
    } catch (error) {
      notifyFailure("Could not switch the agent", error);
    }
  };

  return (
    <div
      role="status"
      className={
        failed
          ? "flex shrink-0 items-start gap-2 border-b border-destructive-subtle-border bg-destructive-subtle px-3 py-2 text-xs text-destructive"
          : limited
            ? "flex shrink-0 items-start gap-2 border-b border-notice-border bg-notice px-3 py-2 text-xs text-warning"
            : "flex shrink-0 items-start gap-2 border-b border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      }
    >
      {failed || limited ? (
        <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
      ) : (
        <CircleSlash className="mt-px size-3.5 shrink-0" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {failed
            ? "The turn failed"
            : limited
              ? "The usage limit was reached"
              : "This session's agent has stopped"}
        </p>
        {thread.statusReason ? <p className="mt-0.5 break-words">{thread.statusReason}</p> : null}
        {thread.status === "closed" ? (
          <p className="mt-0.5">Send a message and m4code starts the agent again.</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {prompt !== null ? (
          <Button
            type="button"
            size="xs"
            variant={failed ? "outline" : "secondary"}
            onClick={() => void retryTurn(thread.id, prompt)}
          >
            <RefreshCw aria-hidden />
            Retry
          </Button>
        ) : null}
        {alternatives.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="xs" variant="outline">
                Change agent
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Hand this conversation to</DropdownMenuLabel>
              {alternatives.map((info) => (
                <DropdownMenuItem key={info.harness} onSelect={() => void changeHarness(info)}>
                  {info.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </div>
  );
}
