import { useState, type ReactNode } from "react";

import { Input } from "@/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";
import { cn } from "@/lib/utils";

/** The controls every settings page is built from: a section, a row, and a couple of pickers. */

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
    <section className="mt-5 first:mt-0">
      <h3 className="mb-2 px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h3>
      <div className="divide-y divide-border/60 rounded-lg border border-border/60">{children}</div>
      {footnote === undefined ? null : (
        <p className="mt-2 px-1 text-xs text-subtle-foreground">{footnote}</p>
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
        "flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {description === undefined ? null : (
          <p className="mt-0.5 text-xs leading-relaxed text-subtle-foreground">{description}</p>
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
      <SelectTrigger size="sm" aria-label={label} className={cn("min-w-40", className)}>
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
    <div role="group" aria-label={label} className="flex items-center rounded-md bg-muted p-[3px]">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onPick(option.value)}
          className={cn(
            "cursor-pointer rounded-sm px-2.5 py-1 text-xs transition-colors outline-none",
            option.value === value
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A text setting: it saves on blur or Enter, and shows what the host holds until it is touched. */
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
      className={cn("h-7 w-56 font-mono text-xs", className)}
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

/** A whole number setting, clamped to what the host accepts. */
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
        className="h-7 w-16 text-center font-mono text-xs"
        value={shown}
        onChange={(event) => setDraft({ base: value, text: event.target.value })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {suffix === undefined ? null : <span className="text-xs text-muted-foreground">{suffix}</span>}
    </div>
  );
}
