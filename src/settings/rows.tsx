import { useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Input } from "@/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";

/**
 * The controls every settings page is built from, at the old app's density: a section whose label is a 10.5px
 * uppercase heading, rows divided by hairlines, and a picker row.
 */

export function SettingsSection({
  title,
  footnote,
  children,
}: {
  title: string;
  footnote?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-5 first:mt-1">
      <h3 className="px-3.5 pb-1 text-[10.5px] font-semibold tracking-[0.08em] text-subtle-foreground uppercase">
        {title}
      </h3>
      <div className="divide-y divide-border">{children}</div>
      {footnote === undefined ? null : (
        <p className="mt-1.5 px-3.5 text-[11.5px] text-subtle-foreground">{footnote}</p>
      )}
    </section>
  );
}

export function SettingRow({
  label,
  description,
  control,
  children,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="text-[13px] leading-5 text-foreground">{label}</div>
        {description === undefined ? null : (
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-subtle-foreground">{description}</p>
        )}
        {children}
      </div>
      {control === undefined ? null : (
        <div className="flex shrink-0 items-center gap-2">{control}</div>
      )}
    </div>
  );
}

export interface Choice {
  value: string;
  label: string;
}

/** A picker for one setting; `value` is what the setting holds, `onPick` gets the chosen value back. */
export function SettingSelect({
  label,
  value,
  choices,
  onPick,
  disabled,
  className,
}: {
  label: string;
  value: string;
  choices: Choice[];
  onPick: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onPick} disabled={disabled}>
      <SelectTrigger size="sm" aria-label={label} className={cn("min-w-40 border-border bg-card", className)}>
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

/** A few options shown side by side, for a setting with three or so values. */
export function SettingChoices<T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onPick: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex h-7 items-center gap-0.5 rounded-md bg-muted p-0.5"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onPick(option.value)}
          className={cn(
            "grid h-6 min-w-0 flex-1 place-items-center rounded-[4px] px-2 text-[12px] whitespace-nowrap outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
            option.value === value
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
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
      className={cn("h-7 w-56 font-mono text-[12px]", className)}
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
    <div className="flex items-center gap-1.5">
      <Input
        aria-label={label}
        inputMode="numeric"
        className="h-7 w-16 text-center font-mono text-[12px]"
        value={shown}
        onChange={(event) => setDraft({ base: value, text: event.target.value })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {suffix === undefined ? null : <span className="text-[11.5px] text-subtle-foreground">{suffix}</span>}
    </div>
  );
}
