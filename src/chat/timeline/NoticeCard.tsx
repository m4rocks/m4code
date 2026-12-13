import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

import type { NoticeTone } from "./notice.logic";

/**
 * Compact outlined notice card matching `ChatView`'s background (`bg-background`). Renders a single line when given
 * only `description`, or `title` and `description` stacked vertically (e.g. subagent name and current step).
 */

interface ToneStyle {
  border: string;
  interactive: string;
  icon: string;
  title: string;
  description: string;
}

const TONE_STYLES: Record<NoticeTone, ToneStyle> = {
  error: {
    border: "border-destructive/25",
    interactive: "hover:border-destructive/45 hover:bg-card/30",
    icon: "text-destructive",
    title: "text-destructive",
    description: "text-destructive",
  },
  handoff: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-state-merged",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  compaction: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  fresh: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-success",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  limit: {
    border: "border-warning/25",
    interactive: "hover:border-warning/45 hover:bg-card/30",
    icon: "text-warning",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  stopped: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-muted-foreground",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  subagent: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  info: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  claude: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-harness-claude",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  codex: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-harness-codex",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  antigravity: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-harness-antigravity",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  opencode: {
    border: "border-border/50",
    interactive: "hover:border-border hover:bg-card/30",
    icon: "text-foreground",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
};

export interface NoticeCardProps {
  icon: ReactNode;
  tone: NoticeTone;
  /** Optional heading stacked vertically above `description` (used for subagent cards). */
  title?: ReactNode;
  /** Single-line notice body, or secondary line under `title`. */
  description?: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
  /** Makes the primary card surface clickable (e.g. opening the linked subagent split pane). */
  onClick?: () => void;
  clickLabel?: string;
  role?: "note" | "status";
  children?: ReactNode;
  className?: string;
}

export function NoticeCard({
  icon,
  tone,
  title,
  description,
  badge,
  action,
  onClick,
  clickLabel,
  role = "note",
  children,
  className,
}: NoticeCardProps) {
  const style = TONE_STYLES[tone];
  const stacked = title !== undefined && title !== null && description !== undefined && description !== null;

  const mainContent = (
    <>
      <span aria-hidden className={cn("flex shrink-0 items-center [&_svg]:size-3", style.icon)}>
        {icon}
      </span>
      {stacked ? (
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span className={cn("min-w-0 truncate text-[12px] font-medium leading-[1.35]", style.title)}>{title}</span>
          <span className="min-w-0 truncate text-[11.5px] leading-[1.35] text-muted-foreground">{description}</span>
        </span>
      ) : (
        <span className={cn("min-w-0 flex-1 truncate text-left text-[12px] leading-[1.35]", title !== undefined && title !== null ? style.title : style.description)}>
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
        "group/notice flex w-full min-w-0 flex-col overflow-hidden rounded-md border bg-background transition-colors",
        style.border,
        onClick !== undefined && style.interactive,
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-1">
        {onClick !== undefined ? (
          <button
            type="button"
            onClick={onClick}
            aria-label={clickLabel}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:underline"
          >
            {mainContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{mainContent}</div>
        )}
        {action ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
      </div>
      {children ? (
        <div className="border-t border-border/50 px-2.5 py-2">{children}</div>
      ) : null}
    </div>
  );
}
