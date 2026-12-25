import type { ReactNode } from "react";

import { useShellLayout } from "@/shell/layout";

import { ChatMarkdown } from "../markdown/ChatMarkdown";
import { NoticeCard } from "./NoticeCard";

/**
 * A completion review's one line: running, then how it came out. When it asked for changes, what it asked stands under
 * the line, since the message that carried it to the agent is not shown. The reviewer's own session opens beside the chat.
 */
export function ReviewNotice({ icon, text, threadId }: { icon: ReactNode; text: string; threadId: string | null }) {
  const [line = "", ...rest] = text.split("\n");
  const findings = rest.join("\n").trim();
  return (
    <NoticeCard
      icon={icon}
      kind="review"
      text={line}
      wrap
      action={
        threadId === null ? null : (
          <button
            type="button"
            onClick={() => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId, toolCallId: null })}
            className="shrink-0 rounded-sm text-[12.5px] text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
          >
            Open reviewer
          </button>
        )
      }
    >
      {findings === "" ? null : (
        <div className="mx-auto mt-1 max-h-64 w-full max-w-[85%] overflow-y-auto rounded-md border border-border px-3 py-2 text-[13px]">
          <ChatMarkdown text={findings} />
        </div>
      )}
    </NoticeCard>
  );
}
