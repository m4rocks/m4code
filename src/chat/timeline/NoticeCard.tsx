import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { harnessColorClass, isHarness } from "@/lib/harness";
import { cn } from "@/lib/utils";

import type { NoticeKindKey, NoticeTone } from "./notice.logic";

/**
 * Centered notice with hairlines matching `ChatView`'s background (`bg-background`). Renders a single line when given
 * only `description`, or `title` and `description` stacked vertically (e.g. subagent name and current step).
 */

const NOTICE_ICONS: Record<NoticeKindKey, string> = {
  error: "text-destructive",
  handoff: "text-state-merged",
  compaction: "text-info",
  fresh: "text-success",
  limit: "text-warning",
  stopped: "text-muted-foreground",
  subagent: "text-info",
  info: "text-info",
};

export interface NoticeCardProps {
  icon: ReactNode;
  tone: NoticeTone;
  /** Optional heading stacked vertically above `description` (used for subagent cards). */
  title?: ReactNode;
  /** Single-line notice body, or secondary line under `title`. */
  description?: ReactNode;
  wrapDescription?: boolean;
  badge?: ReactNode;
  action?: ReactNode;
  /** Makes the primary card surface clickable (e.g. opening the linked subagent split pane). */
  onClick?: () => void;
  clickLabel?: string;
  role?: "note"| "status";
  children?: ReactNode;
  className?: string;
}

export function NoticeCard({
  icon,
  tone,
  title,
  description,
  wrapDescription = false,
  badge,
  action,
  onClick,
  clickLabel,
  role = "note",
  children,
  className,
}: NoticeCardProps) {
  const iconColor = isHarness(tone) ? harnessColorClass(tone, "text-foreground") : NOTICE_ICONS[tone];
  const titleColor = tone === "error" ? "text-destructive" : "text-foreground";
  const descriptionColor = tone === "error" ? "text-destructive" : "text-muted-foreground";
  const stacked = title !== undefined && title !== null && description !== undefined && description !== null;

  const mainContent = (
    <>
      <span aria-hidden className={cn("flex shrink-0 items-center [&_svg]:size-3", iconColor)}>
        {icon}
      </span>
      {stacked ? (
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span className={cn("min-w-0 truncate text-[12.5px] font-medium leading-[1.35]", titleColor)}>{title}</span>
          <span className="min-w-0 truncate text-[12px] leading-[1.35] text-muted-foreground">{description}</span>
        </span>
      ) : (
        <span className={cn("min-w-0 flex-1 text-left text-[12.5px] leading-[1.35]", wrapDescription ? "whitespace-normal break-words" : "truncate", title !== undefined && title !== null ? titleColor : descriptionColor)}>
          {description ?? title}
        </span>
      )}
      {badge ? <span className="shrink-0">{badge}</span> : null}
      {onClick !== undefined && action === undefined ? (
        <ChevronRight
          aria-hidden
          className="size-3 shrink-0 text-muted-foreground transition-transform group-hover/notice:translate-x-0.5 group-hover/notice:text-foreground"
        />
      ) : null}
    </>
  );

  return (
    <div
      role={role}
      data-notice-tone={tone}
      className={cn(
        "group/notice flex w-full min-w-0 flex-col overflow-hidden rounded-md bg-background transition-colors",
        onClick !== undefined && "hover:bg-card/30",
        className,
      )}
    >
      <div className="flex min-w-0 items-center justify-center gap-3 py-1 before:h-px before:min-w-3 before:flex-1 before:bg-border after:h-px after:min-w-3 after:flex-1 after:bg-border">
        {onClick !== undefined ? (
          <button
            type="button"
            onClick={onClick}
            aria-label={clickLabel}
            className="flex min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:underline"
          >
            {mainContent}
          </button>
        ) : (
          <div className="flex min-w-0 items-center gap-2">{mainContent}</div>
        )}
        {action ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
      </div>
      {children ? (
        <div className="px-2.5 pb-2 pt-1">{children}</div>
      ) : null}
    </div>
  );
}
