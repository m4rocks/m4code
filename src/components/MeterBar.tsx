import type { ComponentPropsWithRef, ReactNode } from "react";

import { cn } from "@/lib/utils";

export interface MeterBarProps extends Omit<ComponentPropsWithRef<"div">, "children"> {
  /** Filled share in `0..1`, or `null` when there is no reading yet. */
  fraction: number | null;
  /** Primary text on the left over the bar; defaults to the rounded percentage or `—`. */
  value?: ReactNode;
  /** Optional secondary text on the right over the bar (reset countdown, token count, status). */
  detail?: ReactNode;
  /** Fill colour class used below the warning (70%) and destructive (90%) thresholds. */
  tone?: string;
  /** Share in `0..1` used to choose warning/destructive colours; defaults to `fraction`. */
  severity?: number | null;
  /** Dims the fill and text (e.g. for a stale reading). */
  dimmed?: boolean;
  /** Optional threshold tick on the bar, as a percentage in `0..100` (e.g. auto-compact threshold or even pace). */
  mark?: number | null;
}

/** How close a share of a limit is to running out: `near` from 70%, `high` from 90%. */
export function meterAlarm(level: number | null): "near" | "high" | null {
  if (level === null || level < 0.7) return null;
  return level >= 0.9 ? "high" : "near";
}

/** A meter's track: how full it is, and an optional tick (even pace, a threshold) as a percentage in `0..100`. */
export function MeterTrack({ share, tone, dimmed = false, mark = null }: { share: number; tone: string; dimmed?: boolean; mark?: number | null }) {
  // The tick stands a pixel proud of the track on both sides, so it reads over the fill and off it.
  return (
    <span className="relative block h-1 w-full rounded-full bg-input">
      <span className={cn("absolute inset-y-0 left-0 rounded-full", tone, dimmed && "opacity-40")} style={{ width: `${share}%` }} />
      {mark === null ? null : (
        <span
          aria-hidden
          className="absolute -inset-y-px w-[2px] -translate-x-1/2 rounded-full bg-foreground ring-1 ring-card"
          style={{ left: `${Math.min(100, Math.max(0, mark))}%` }}
        />
      )}
    </span>
  );
}

/** A meter's colour: the caller's own until the share comes close to running out. */
export function meterTone(level: number | null, tone: string): string {
  const alarm = meterAlarm(level);
  return alarm === "high" ? "bg-destructive" : alarm === "near" ? "bg-warning" : tone;
}

/**
 * Compact horizontal meter: its primary reading on the left, an optional detail on the right, and the bar under them,
 * so neither the fill nor the tick ever runs through the text.
 * Shared by the sidebar usage limits and the session context card so every capacity gauge reads the same way.
 */
export function MeterBar({
  fraction,
  value,
  detail,
  tone = "bg-primary",
  severity,
  dimmed = false,
  mark = null,
  title,
  className,
  ...rest
}: MeterBarProps) {
  const clamped = fraction === null ? null : Math.min(1, Math.max(0, fraction));
  const level = severity === undefined ? clamped : severity;
  const label = value ?? (clamped === null ? "—" : `${Math.round(clamped * 100)}%`);

  return (
    <div
      {...rest}
      className={cn("flex min-w-0 flex-1 flex-col gap-[3px] rounded-[3px]", className)}
      title={title}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-1 leading-4 tabular-nums">
        <span className={cn("shrink-0 text-[12.5px]", clamped === null || dimmed ? "text-subtle-foreground" : "text-foreground")}>
          {label}
        </span>
        {detail === null || detail === undefined ? null : (
          <span className="truncate text-[12px] tracking-tight text-muted-foreground">{detail}</span>
        )}
      </div>
      <MeterTrack share={Math.round((clamped ?? 0) * 100)} tone={meterTone(level, tone)} dimmed={dimmed} mark={mark} />
    </div>
  );
}
