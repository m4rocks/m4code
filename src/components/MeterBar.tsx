import type { ComponentPropsWithRef, ReactNode } from "react";

import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";

const HARNESS_TONES: Partial<Record<Harness, string>> = {
  claude: "bg-harness-claude",
  codex: "bg-harness-codex",
  antigravity: "bg-harness-antigravity",
};

/** Fill colour class for a harness's meter bar, falling back to `fallback` when the harness has no brand tint. */
export function harnessMeterTone(harness: Harness | null | undefined, fallback = "bg-foreground"): string {
  return (harness ? HARNESS_TONES[harness] : undefined) ?? fallback;
}

export interface MeterBarProps extends Omit<ComponentPropsWithRef<"div">, "children"> {
  /** Filled share in `0..1`, or `null` when there is no reading yet. */
  fraction: number | null;
  /** Primary text on the left inside the bar; defaults to the rounded percentage or `—`. */
  value?: ReactNode;
  /** Optional secondary text on the right inside the bar (reset countdown, token count, status). */
  detail?: ReactNode;
  /** Fill colour class used below the warning (70%) and destructive (90%) thresholds. */
  tone?: string;
  /** Share in `0..1` used to choose warning/destructive colours; defaults to `fraction`. */
  severity?: number | null;
  /** Dims the fill and text (e.g. for a stale reading). */
  dimmed?: boolean;
  /** Optional threshold tick inside the bar, as a percentage in `0..100` (e.g. auto-compact threshold or even pace). */
  mark?: number | null;
}

/**
 * Compact horizontal meter bar carrying its primary reading on the left and optional secondary detail on the right.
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
  const fillTone =
    level !== null && level >= 0.9 ? "bg-destructive" : level !== null && level >= 0.7 ? "bg-warning" : tone;
  const label = value ?? (clamped === null ? "—" : `${Math.round(clamped * 100)}%`);
  const clampedMark = mark === null ? null : Math.min(100, Math.max(0, mark));

  return (
    <div
      {...rest}
      className={cn("relative h-5 min-w-0 flex-1 overflow-hidden rounded-[5px] bg-row-hover", className)}
      title={title}
    >
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-[3px]",
          fillTone,
          dimmed ? "opacity-[0.18]" : "opacity-[0.32]",
        )}
        style={{ width: `${Math.round((clamped ?? 0) * 100)}%` }}
      />
      {clampedMark === null ? null : (
        <div
          aria-hidden
          className="absolute inset-y-[3px] w-[1.5px] -translate-x-1/2 rounded-full bg-muted-foreground/60"
          style={{ left: `${clampedMark}%` }}
        />
      )}
      <div className="absolute inset-0 flex items-center justify-between gap-1.5 px-[5px] tabular-nums">
        <span className={cn("shrink-0 text-[12px]", clamped === null || dimmed ? "text-subtle-foreground" : "text-foreground")}>
          {label}
        </span>
        {detail === null || detail === undefined ? null : (
          <span
            className={cn(
              "truncate text-[11px]",
              clamped === null || dimmed ? "text-subtle-foreground" : "text-muted-foreground",
            )}
          >
            {detail}
          </span>
        )}
      </div>
    </div>
  );
}
