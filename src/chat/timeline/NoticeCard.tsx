import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

import type { NoticeKindKey } from "./notice.logic";

const ICON_COLORS: Record<NoticeKindKey, string> = {
  error: "text-destructive",
  handoff: "text-state-merged",
  compaction: "text-info",
  fresh: "text-success",
  limit: "text-warning",
  stopped: "text-muted-foreground",
  subagent: "text-info",
  review: "text-info",
  info: "text-info",
};

/** Centered one-line notice with hairlines matching `ChatView`'s background (`bg-background`). */
export function NoticeCard({
  icon,
  kind,
  text,
  wrap = false,
  action,
  children,
  className,
}: {
  icon: ReactNode;
  kind: NoticeKindKey;
  text: string;
  /** Show all of a long notice on as many lines as it takes, rather than cutting it. */
  wrap?: boolean;
  /** Sits after the words, as a link to what they are about. */
  action?: ReactNode;
  /** Sits under the line. */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div role="note" className={cn("flex w-full min-w-0 flex-col overflow-hidden rounded-md bg-background transition-colors", className)}>
      <div className="flex min-w-0 items-center justify-center gap-3 py-1 before:h-px before:min-w-3 before:flex-1 before:bg-border after:h-px after:min-w-3 after:flex-1 after:bg-border">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("flex shrink-0 items-center [&_svg]:size-3", ICON_COLORS[kind])}>
            {icon}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 text-left text-[12.5px] leading-[1.35]",
              wrap ? "whitespace-normal break-words" : "truncate",
              kind === "error" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {text}
          </span>
          {action}
        </div>
      </div>
      {children}
    </div>
  );
}
