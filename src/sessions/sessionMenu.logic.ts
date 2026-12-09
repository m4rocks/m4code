import {
  isArchived,
  isUnread,
  sessionStatus,
  snoozePresets,
  type SessionThread,
  type SnoozePreset,
} from "./sessionList.logic";

/**
 * A session's menu as data, so the row's right-click menu, its hover button and the `threads.*` commands all
 * run the same entries. `sessionActions.ts` maps an entry id back to a host call.
 */

export type SessionMenuIcon =
  | "rename"
  | "pin"
  | "unpin"
  | "snooze"
  | "unsnooze"
  | "settle"
  | "unsettle"
  | "read"
  | "unread"
  | "archive"
  | "unarchive"
  | "fork"
  | "review"
  | "compact"
  | "delete";

export interface SessionMenuAction {
  kind: "action";
  id: string;
  label: string;
  /** A muted trailing detail, such as the hour a snooze wakes. */
  hint?: string;
  icon: SessionMenuIcon;
  destructive?: boolean;
  disabled?: boolean;
}

export interface SessionMenuSeparator {
  kind: "separator";
}

export interface SessionMenuSubmenu {
  kind: "submenu";
  id: string;
  label: string;
  icon: SessionMenuIcon;
  disabled?: boolean;
  children: SessionMenuAction[];
}

export type SessionMenuEntry = SessionMenuAction | SessionMenuSeparator | SessionMenuSubmenu;

/** A snooze entry's id carries the wake it sets, so an action needs no second lookup. */
export function snoozeEntryId(preset: SnoozePreset): string {
  return `snooze:${preset.id}:${preset.until}`;
}

export function buildSessionMenu(thread: SessionThread, now: number): SessionMenuEntry[] {
  const status = sessionStatus(thread);
  const snoozed = thread.snoozedUntil !== null && thread.snoozedUntil > now;
  const presets = snoozed ? [] : snoozePresets(now);
  // A session that waits on the user would wake at once, so snoozing it would only hide it.
  const snoozeBlocked = status === "needsYou";

  const snooze: SessionMenuEntry = snoozed
    ? { kind: "action", id: "unsnooze", label: "Unsnooze", icon: "unsnooze" }
    : {
        kind: "submenu",
        id: "snooze",
        label: "Snooze",
        icon: "snooze",
        disabled: snoozeBlocked || presets.length === 0,
        children: presets.map((preset) => ({
          kind: "action",
          id: snoozeEntryId(preset),
          label: preset.label,
          hint: preset.when,
          icon: "snooze",
        })),
      };

  return [
    { kind: "action", id: "rename", label: "Rename", icon: "rename" },
    thread.pinnedAt === null
      ? { kind: "action", id: "pin", label: "Pin", icon: "pin" }
      : { kind: "action", id: "unpin", label: "Unpin", icon: "unpin" },
    snooze,
    thread.settledAt === null
      ? { kind: "action", id: "settle", label: "Mark done", icon: "settle" }
      : { kind: "action", id: "unsettle", label: "Mark not done", icon: "unsettle" },
    { kind: "separator" },
    isUnread(thread)
      ? { kind: "action", id: "read", label: "Mark read", icon: "read" }
      : { kind: "action", id: "unread", label: "Mark unread", icon: "unread" },
    isArchived(thread)
      ? { kind: "action", id: "unarchive", label: "Unarchive", icon: "unarchive" }
      : { kind: "action", id: "archive", label: "Archive", icon: "archive" },
    { kind: "action", id: "fork", label: "Fork", icon: "fork" },
    { kind: "action", id: "review", label: "Review", icon: "review" },
    { kind: "action", id: "compact", label: "Compact", icon: "compact" },
    { kind: "separator" },
    { kind: "action", id: "delete", label: "Delete", icon: "delete", destructive: true },
  ];
}
