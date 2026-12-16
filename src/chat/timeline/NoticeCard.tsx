import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

import type { NoticeTone } from "./notice.logic";

/**
 * Centered notice with hairlines matching `ChatView`'s background (`bg-background`). Renders a single line when given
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
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-destructive",
    title: "text-destructive",
    description: "text-destructive",
  },
  handoff: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-state-merged",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  compaction: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  fresh: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-success",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  limit: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-warning",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  stopped: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-muted-foreground",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  subagent: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  info: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-info",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  claude: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-harness-claude",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  codex: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-harness-codex",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  antigravity: {
    border: "",
    interactive: "hover:bg-card/30",
    icon: "text-harness-antigravity",
    title: "text-foreground",
    description: "text-muted-foreground",
  },
  opencode: {
    border: "",
    interactive: "hover:bg-card/30",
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
  role?: "note"| "status";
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
        "group/notice flex w-full min-w-0 flex-col overflow-hidden rounded-md bg-background transition-colors",
        style.border,
        onClick !== undefined && style.interactive,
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
