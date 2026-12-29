import { RefreshCw, RotateCcw } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { isImeKey } from "@/lib/ime";
import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/select";
import { Switch } from "@/ui/switch";

import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * The controls every settings page is built from, at the old app's density: a toolbar, a section under a small heading,
 * its rows, and a picker row. A row's buttons are `compact` and its fields `sm`.
 */

export function SettingsSection({
  title,
  action,
  footnote,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  footnote?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-4 first:mt-0">
      <div className="flex min-h-8 items-center justify-between gap-2 px-4 pb-1 md:px-6">
        <h3 className="min-w-0 text-2sm leading-snug font-medium wrap-anywhere text-muted-foreground">
          {title}
        </h3>
        {action === undefined ? null : <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
      </div>
      <div className="mx-4 overflow-hidden rounded-[var(--panel-radius)] bg-card md:mx-6">{children}</div>
      {footnote === undefined ? null : (
        <p className="mt-2 px-4 text-2sm text-subtle-foreground md:px-6">{footnote}</p>
      )}
    </section>
  );
}

/** What acts on a whole page or picks what it shows, on the line and at the height of a section's title. */
export function SettingsToolbar({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex min-h-8 flex-wrap items-center justify-between gap-2 px-4 pb-1 md:px-6", className)} {...props} />;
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
  /** Shown as a revert-to-default icon button after the label when the setting differs from its default. */
  onReset?: () => void;
  resetLabel?: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-setting={typeof label === "string" ? label : undefined}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3",
        "max-sm:has-[[aria-haspopup],input:not([type=checkbox])]:grid max-sm:grid-cols-[minmax(0,1fr)_auto]",
        className,
      )}
    >
      <div className="min-w-0 flex-[1_1_14rem] max-sm:basis-40 max-sm:col-span-full">
        <div className="flex min-w-0 items-center gap-1 text-sm leading-5 text-foreground">
          {/* A label that is a field of its own (a project being renamed) takes the line. */}
          <div className={cn("min-w-0 wrap-anywhere", typeof label !== "string" && "flex-1")}>{label}</div>
          {/* With the label, so that it comes and goes without moving the control, and a switch keeps its place at the end
              of the row. Drawn small, pressed anywhere in a finger's reach of it. */}
          {onReset === undefined ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-touch="off"
              aria-label={resetLabel ?? (typeof label === "string" ? `Revert ${label} to default` : "Revert to default")}
              title="Revert to default"
              onClick={onReset}
              className="relative -my-1 text-subtle-foreground after:absolute hover:text-foreground pointer-coarse:after:-inset-2"
            >
              <RotateCcw aria-hidden />
            </Button>
          )}
        </div>
        {description === undefined ? null : (
          <div className="mt-0.5 text-2sm leading-relaxed wrap-anywhere text-muted-foreground">{description}</div>
        )}
        {children}
      </div>
      {control === undefined ? null : (
        <div
          className={cn(
            "flex min-w-0 max-w-full flex-wrap items-center gap-2 max-sm:has-[[aria-haspopup],input:not([type=checkbox])]:contents",
            // Buttons and a switch are too much to share the label's line on a phone: they take the next one, and the
            // switch stays at the end of the row, under every other row's.
            "max-sm:has-[[data-slot=button]~[data-slot=switch]]:w-full max-sm:[&>[data-slot=button]~[data-slot=switch]]:ms-auto",
          )}
        >
          {control}
        </div>
      )}
    </div>
  );
}

/** A setting that is on or off. With a `fallback`, a revert button shows while the setting differs from it. */
export function SwitchRow({
  label,
  name,
  checked,
  fallback,
  onChange,
  disabled,
  beside,
  ...row
}: Omit<ComponentProps<typeof SettingRow>, "control" | "onReset"> & {
  /** What the switch is called, when that is not the label. */
  name?: string;
  checked: boolean;
  fallback?: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Another control, before the switch. */
  beside?: ReactNode;
}) {
  return (
    <SettingRow
      {...row}
      label={label}
      onReset={!disabled && fallback !== undefined && checked !== fallback ? () => onChange(fallback) : undefined}
      control={
        <>
          {beside}
          <Switch
            aria-label={name ?? (typeof label === "string" ? label : undefined)}
            checked={checked}
            disabled={disabled}
            onCheckedChange={onChange}
          />
        </>
      }
    />
  );
}

/** A switch over one on/off key of the host's settings, which is `fallback` until someone sets it. */
export function FlagRow({ settings, path, hostId, fallback = true, ...row }: Omit<ComponentProps<typeof SwitchRow>, "checked" | "onChange"> & {
  settings: JsonValue | null;
  path: string;
  /** The device a machine-local setting belongs to. */
  hostId?: string | null;
}) {
  return (
    <SwitchRow
      {...row}
      fallback={fallback}
      checked={settingFlag(settings, path, fallback)}
      onChange={(next) => writeSetting(path, next, hostId)}
    />
  );
}

/** A setting picked from a list; `onPick` gets the chosen value. With a `fallback`, it can be reverted to that. */
export function SelectRow<T extends string>({
  label,
  name = label,
  description,
  value,
  fallback,
  choices,
  onPick,
  className,
  disabled,
}: {
  label: string;
  /** What the picker is called, when that is not the label. */
  name?: string;
  description?: ReactNode;
  value: T;
  fallback?: T;
  choices: { value: T; label: string }[];
  onPick: (value: T) => void;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <SettingRow
      label={label}
      description={description}
      onReset={!disabled && fallback !== undefined && value !== fallback ? () => onPick(fallback) : undefined}
      control={
        <Select value={value} onValueChange={(next) => onPick(next as T)} disabled={disabled}>
          <SelectTrigger size="sm" aria-label={name} className={cn("min-w-40 max-w-full bg-background hover:bg-row-hover max-sm:col-span-full max-sm:w-full", className)}>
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
      }
    />
  );
}

/** An input that commits when it loses focus. `onCommit` answers with the text to keep showing, or null for `value`. */
function DraftInput({ value, onCommit, ...props }: Omit<ComponentProps<typeof Input>, "value"> & {
  value: string;
  onCommit: (text: string) => string | null;
}) {
  // A draft remembers the host value it was typed against: the host's answer replaces it, not an effect.
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  // Dropped for good, so a value that later returns to `base` does not bring the old text back.
  if (draft !== null && draft.base !== value) setDraft(null);
  return (
    <Input
      {...props}
      value={draft !== null && draft.base === value ? draft.text : value}
      onChange={(event) => setDraft({ base: value, text: event.target.value })}
      onBlur={() => {
        if (draft === null) return;
        const text = onCommit(draft.text);
        setDraft(text === null ? null : { base: value, text });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !isImeKey(event.nativeEvent)) event.currentTarget.blur();
      }}
    />
  );
}

/** A text setting, which an empty field clears. */
export function TextRow({
  label,
  name = label,
  description,
  value,
  onCommit,
  placeholder,
  disabled,
}: {
  label: string;
  /** What the field is called, when that is not the label. */
  name?: string;
  description: ReactNode;
  value: string;
  onCommit: (value: string) => void;
  placeholder: string;
  disabled?: boolean;
}) {
  return (
    <SettingRow
      label={label}
      description={description}
      onReset={!disabled && value !== "" ? () => onCommit("") : undefined}
      control={
        <DraftInput
          aria-label={name}
          className="h-8 w-56 max-w-full font-mono text-2sm max-sm:col-span-full max-sm:w-full"
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onCommit={(text) => {
            const next = text.trim();
            if (next !== value) onCommit(next);
            return next;
          }}
        />
      }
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
  suffix: string;
}) {
  return (
    <div className="flex items-center gap-1.5 max-sm:col-span-full">
      <DraftInput
        aria-label={label}
        inputMode="numeric"
        className="h-8 w-16 text-center font-mono text-2sm"
        value={String(value)}
        onCommit={(text) => {
          const next = Math.min(Math.max(Number.parseInt(text, 10), min), max);
          if (!Number.isNaN(next) && next !== value) onCommit(next);
          return null;
        }}
      />
      <span className="text-2sm text-subtle-foreground">{suffix}</span>
    </div>
  );
}

/** The desktops a per-device page or section can be pointed at, and the one it is on. */
export interface DeviceScope {
  envs: EnvironmentState[];
  hostId: string | null;
  onPickHost: (id: string) => void;
}

/** Device selector for per-device settings pages and sections, once there is more than one device. */
export function DeviceScopeSelect({
  envs,
  hostId,
  onPickHost,
  ariaLabel = "Settings device scope",
  className = "w-[152px]",
}: DeviceScope & { ariaLabel?: string; className?: string }) {
  if (envs.length < 2 || hostId === null) return null;
  return (
    <Select value={hostId} onValueChange={onPickHost}>
      <SelectTrigger size="sm" aria-label={ariaLabel} className={cn("h-6 bg-card px-2 text-xs", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {envs.map((env) => (
          <SelectItem key={env.id} value={env.id} className="text-xs">
            <span className="flex min-w-0 items-center gap-1.5">
              <DeviceIcon hostId={env.id} name={env.name} className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{env.name}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Which device a page's or section's settings stay on: a picker once there are several, else that they stay on this one. */
export function LocalScope(props: ComponentProps<typeof DeviceScopeSelect>) {
  return props.envs.length > 1 && props.hostId !== null ? <DeviceScopeSelect {...props} /> : <ScopeBadge />;
}

/** Quiet indicator that a page, section or row syncs across `synced` devices, or stays on this one. */
export function ScopeBadge({ synced, title, className }: { synced?: number; title?: string; className?: string }) {
  const local = synced === undefined;
  const thisDevice = useAppStore((state) => state.primaryHostId);
  const iconClass = "size-3 shrink-0 text-subtle-foreground";
  return (
    <span
      title={title ?? (local ? "These settings stay on this device and do not sync" : "These settings are the same on every connected device")}
      className={cn("inline-flex h-6 w-fit items-center gap-1.5 rounded-md bg-muted px-2 text-xs text-muted-foreground", className)}
    >
      {local ? <DeviceIcon hostId={thisDevice} name="" className={iconClass} /> : <RefreshCw aria-hidden className={iconClass} />}
      <span className="truncate">{local ? "Local only" : `Synced to ${synced} devices`}</span>
    </span>
  );
}
