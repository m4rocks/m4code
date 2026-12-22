import { Laptop, RefreshCw, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";

/**
 * The controls every settings page is built from, at the old app's density: a section under a small heading,
 * rows divided by hairlines, and a picker row.
 */

export function SettingsSection({
  title,
  action,
  footnote,
  children,
}: {
  title: string;
  action?: ReactNode;
  footnote?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-5 first:mt-1">
      <div className="flex items-center justify-between gap-2 px-4 pb-2 md:px-6">
        <h3 className="min-w-0 truncate text-[13px] font-medium text-muted-foreground">
          {title}
        </h3>
        {action === undefined ? null : <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
      </div>
      <div className="mx-4 overflow-hidden rounded-[var(--panel-radius)] bg-card md:mx-6">{children}</div>
      {footnote === undefined ? null : (
        <p className="mt-2 px-4 text-[12.5px] text-subtle-foreground md:px-6">{footnote}</p>
      )}
    </section>
  );
}

export function SettingRow({
  label,
  description,
  control,
  onReset,
  resetLabel,
  children,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  /** Shown as a revert-to-default icon button beside the control when the setting differs from its default. */
  onReset?: () => void;
  resetLabel?: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-setting={typeof label === "string" ? label : undefined}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3.5 md:gap-y-2 md:px-4 md:py-3",
        "max-sm:has-[[aria-haspopup],input:not([type=checkbox])]:grid max-sm:grid-cols-[minmax(0,1fr)_auto]",
        className,
      )}
    >
      {/* On phones, fields take the full next line. A reset stays beside the label so it cannot shift the field. */}
      <div className={cn("min-w-0 flex-[1_1_14rem]", !onReset && "max-sm:col-span-full")}>
        <div className="text-[14px] leading-5 wrap-anywhere text-foreground">{label}</div>
        {description === undefined ? null : (
          <div className="mt-0.5 text-[12.5px] leading-relaxed wrap-anywhere text-muted-foreground">{description}</div>
        )}
        {children}
      </div>
      {control === undefined && onReset === undefined ? null : (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 max-sm:has-[[aria-haspopup],input:not([type=checkbox])]:contents">
          {onReset === undefined ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={resetLabel ?? (typeof label === "string" ? `Revert ${label} to default` : "Revert to default")}
              title="Revert to default"
              onClick={onReset}
              className="text-subtle-foreground hover:text-foreground"
            >
              <RotateCcw aria-hidden />
            </Button>
          )}
          {control}
        </div>
      )}
    </div>
  );
}

export interface Choice {
  value: string;
  label: string;
}

/** A picker for one setting; `value` is what the setting holds, `onPick` gets the chosen value back. */
export function SettingSelect<T extends string = string>({
  label,
  value,
  choices,
  onPick,
  disabled,
  className,
}: {
  label: string;
  value: T;
  choices: { value: T; label: string }[];
  onPick: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={(next) => onPick(next as T)} disabled={disabled}>
      <SelectTrigger size="sm" aria-label={label} className={cn("min-w-40 max-w-full bg-background hover:bg-row-hover max-sm:col-span-full max-sm:w-full", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A text field for a settings row. */
export function SettingText({
  label,
  value,
  onCommit,
  placeholder,
  className,
}: {
  label: string;
  value: string;
  onCommit: (value: string) => void;
  placeholder?: string;
  className?: string;
}) {
  // A draft remembers the host value it was typed against: the host's answer replaces it, not an effect.
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const shown = draft !== null && draft.base === value ? draft.text : value;

  const commit = () => {
    if (draft === null) return;
    const next = draft.text.trim();
    setDraft({ base: value, text: next });
    if (next !== value) onCommit(next);
  };

  return (
    <Input
      aria-label={label}
      className={cn("h-8 w-56 max-w-full font-mono text-[13px] max-sm:col-span-full max-sm:w-full", className)}
      placeholder={placeholder}
      value={shown}
      onChange={(event) => setDraft({ base: value, text: event.target.value })}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

/** A number field for a settings row, clamped to its range when it loses focus. */
export function SettingNumber({
  label,
  value,
  min,
  max,
  onCommit,
  suffix,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
  suffix?: string;
}) {
  const [draft, setDraft] = useState<{ base: number; text: string } | null>(null);
  const shown = draft !== null && draft.base === value ? draft.text : String(value);

  const commit = () => {
    if (draft === null) return;
    const parsed = Number.parseInt(draft.text, 10);
    setDraft(null);
    if (Number.isNaN(parsed)) return;
    const next = Math.min(Math.max(parsed, min), max);
    if (next !== value) onCommit(next);
  };

  return (
    <div className="flex items-center gap-1.5 max-sm:col-span-full">
      <Input
        aria-label={label}
        inputMode="numeric"
        className="h-8 w-16 text-center font-mono text-[13px]"
        value={shown}
        onChange={(event) => setDraft({ base: value, text: event.target.value })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {suffix === undefined ? null : <span className="text-[12.5px] text-subtle-foreground">{suffix}</span>}
    </div>
  );
}

export interface SettingsEnv {
  id: string;
  name: string;
  isLocal: boolean;
}

/** Device selector for per-device settings pages and sections. */
export function DeviceScopeSelect({
  envs,
  hostId,
  onPickHost,
  ariaLabel = "Settings device scope",
  compact = false,
  className,
}: {
  envs: SettingsEnv[];
  hostId: string;
  onPickHost: (id: string) => void;
  ariaLabel?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <Select value={hostId} onValueChange={onPickHost}>
      <SelectTrigger
        size="sm"
        aria-label={ariaLabel}
        className={cn(
          "bg-card",
          compact ? "h-6 px-2 text-[11.5px]" : "h-8 text-[13px]",
          className,
        )}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {envs.map((env) => (
          <SelectItem key={env.id} value={env.id} className="text-xs">
            <span className="flex items-center gap-1.5">
              <DeviceIcon name={env.name} isLocal={env.isLocal} className="size-[13px] shrink-0" />
              <span className="truncate">{env.name}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Quiet indicator showing whether a page, section, or row syncs across devices or stays local. */
export function ScopeBadge({
  kind,
  label,
  title,
  compact = false,
  className,
}: {
  kind: "synced" | "local";
  label: string;
  title?: string;
  compact?: boolean;
  className?: string;
}) {
  const Icon = kind === "synced" ? RefreshCw : Laptop;
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md bg-muted text-muted-foreground",
        compact ? "h-6 px-2 text-[11.5px]" : "h-8 px-2.5 text-[13px]",
        className,
      )}
    >
      <Icon aria-hidden className={cn("shrink-0 text-subtle-foreground", compact ? "size-3" : "size-3.5")} />
      <span className="truncate">{label}</span>
    </span>
  );
}
