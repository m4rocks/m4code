import type { ReactNode } from "react";

import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import type { GithubLabel } from "@/protocol/GithubLabel";
import { Button } from "@/ui/button";

import { avatarColor, labelStyle, monogram, type StateIcon, type StateStyle, type Tone } from "./pane.logic";

export function PaneTab({ active, count, children, onClick }: { active: boolean; count?: number; children: ReactNode; onClick: () => void }) {
  return (
    <Button
      variant="ghost"
      aria-pressed={active}
      onClick={onClick}
      className="h-9 gap-1.5 px-2.5 text-[13px] text-muted-foreground hover:bg-row-hover aria-pressed:bg-row-active aria-pressed:text-foreground"
    >
      {children}
      {count !== undefined && <span className="text-xs tabular-nums text-subtle-foreground">{count}</span>}
    </Button>
  );
}

/** A small quiet button of the pane's own chrome. */
export function IconButton({ label, onClick, className, children }: { label: string; onClick: () => void; className?: string; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn("size-6 rounded-[5px] text-muted-foreground hover:text-foreground", className)}
    >
      {children}
    </Button>
  );
}

/** A quiet word about a row or a person: `Draft`, `Outdated`, `Member`. */
export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full bg-secondary px-[7px] py-px text-[12.5px] font-medium text-muted-foreground">{children}</span>
  );
}

/** The colour every GitHub state is drawn in; `currentColor` then colours washes and edges. */
export const TONE_TEXT: Record<Tone, string> = {
  open: "text-state-open",
  closed: "text-state-closed",
  merged: "text-state-merged",
  neutral: "text-state-neutral",
  pending: "text-state-pending",
};

const ICONS: Record<StateIcon, LucideIcon> = {
  "circle-dot": CircleDot,
  "circle-slash": CircleSlash,
  "circle-check": CircleCheck,
  "git-merge": GitMerge,
  "git-pull-request": GitPullRequest,
  "git-pull-request-closed": GitPullRequestClosed,
  "git-pull-request-draft": GitPullRequestDraft,
};

/** An issue's or pull request's state as its icon, in the state's colour. */
export function StateGlyph({ icon, tone, size = 14 }: { icon: StateIcon; tone: Tone; size?: number }) {
  const Icon = ICONS[icon];
  return <Icon aria-hidden size={size} className={cn(TONE_TEXT[tone], "shrink-0")} />;
}

/** The detail's state badge: a pill in the state's colour, washed and edged from `currentColor`. */
export function StatePill({ style }: { style: StateStyle }) {
  return (
    <span
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border px-2 text-[13px] font-medium",
        TONE_TEXT[style.tone],
      )}
      style={{
        borderColor: "color-mix(in srgb, currentColor 45%, transparent)",
        backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)",
      }}
    >
      <StateGlyph icon={style.icon} tone={style.tone} size={13} />
      {style.pill}
    </span>
  );
}

/** A label as GitHub draws it: its own colour, lifted enough to read on the panel. */
export function LabelPill({ label }: { label: GithubLabel }) {
  const style = labelStyle(label.color);
  return (
    <span
      className="inline-block max-w-full truncate rounded-full border px-[7px] text-xs font-medium"
      style={{ borderColor: style.border, backgroundColor: style.background, color: style.text }}
    >
      {label.name}
    </span>
  );
}

/**
 * A centred notice with an icon tile: what the list, the detail and the four "not ready" screens show instead of
 * an empty box, always with the one thing that would help.
 */
export function EmptyState({
  lead,
  title,
  text,
  actions,
}: {
  lead: ReactNode;
  title: string;
  text: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex h-full items-center justify-center px-8">
      <div className="flex max-w-[480px] flex-col items-center justify-center gap-1.5 p-6 text-center">
        <div className="mb-1 flex size-9 items-center justify-center rounded-[8px] bg-accent text-muted-foreground">
          {lead}
        </div>
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <p className="text-[13.5px] text-muted-foreground">{text}</p>
        {actions === undefined ? null : <div className="mt-3 flex flex-wrap items-center justify-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}

/** A monogram tile: GitHub has no avatars here, and a login's first letter is enough to tell people apart. */
export function Avatar({ login, size = 20 }: { login: string; size?: number }) {
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center rounded-full font-bold text-primary-foreground"
      style={{ width: size, height: size, backgroundColor: avatarColor(login), fontSize: Math.round(size * 0.55) }}
    >
      {monogram(login)}
    </span>
  );
}
