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
 * Why the session is not answering, and the one thing to do about it. Drawn as the old app's `notice` pill at the
 * end of the conversation — a failed or limited session offers the turn again or a different agent; a closed one
 * just says the process ended.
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
          ? "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border border-destructive-subtle-border bg-destructive-subtle px-[10px] py-[6px] text-[12px] leading-[1.5] text-destructive"
          : limited
            ? "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border border-notice-border bg-notice px-[10px] py-[6px] text-[12px] leading-[1.5] text-warning"
            : "flex w-full min-w-0 flex-wrap items-center gap-[8px] rounded-[6px] border border-panel-border bg-background px-[10px] py-[6px] text-[12px] leading-[1.5] text-muted-foreground"
      }
    >
      {failed || limited ? (
        <CircleAlert className="size-[12.5px] shrink-0" aria-hidden />
      ) : (
        <CircleSlash className="size-[12.5px] shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1">
        <span className="font-medium">
          {failed
            ? "The turn failed"
            : limited
              ? "The usage limit was reached"
              : "This session's agent has stopped"}
        </span>
        {thread.statusReason ? ` — ${thread.statusReason}` : null}
        {thread.status === "closed" ? " Send a message and m4code starts the agent again." : null}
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
      </span>
    </div>
  );
}
