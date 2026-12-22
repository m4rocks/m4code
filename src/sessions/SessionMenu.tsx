import {
  MessageSquareX,
  MessageSquareReply,
  AlarmClock,
  AlarmClockOff,
  Columns2,
  GitFork,
  Pin,
  PinOff,
  ScrollText,
  Sparkles,
  SquarePen,
  Trash2,
} from "lucide-react";
import type { ComponentType } from "react";

import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/ui/context-menu";

import type { SessionMenuAction, SessionMenuEntry, SessionMenuIcon } from "./sessionMenu.logic";

const ICONS: Record<SessionMenuIcon, ComponentType<{ className?: string }>> = {
  beside: Columns2,
  rename: SquarePen,
  regenerateTitle: Sparkles,
  pin: Pin,
  unpin: PinOff,
  snooze: AlarmClock,
  unsnooze: AlarmClockOff,
  close: MessageSquareX,
  reopen: MessageSquareReply,
  fork: GitFork,
  compact: ScrollText,
  delete: Trash2,
};

function Action({ entry, onAction }: { entry: SessionMenuAction; onAction: (entryId: string) => void }) {
  const Icon = ICONS[entry.icon];
  return (
    <ContextMenuItem
      variant={entry.destructive ? "destructive" : "default"}
      disabled={entry.disabled}
      onSelect={() => onAction(entry.id)}
      className="gap-2 text-xs"
    >
      <Icon className="size-[15px]" />
      <span className="truncate">{entry.label}</span>
      {entry.hint && <span className="ml-auto shrink-0 text-subtle-foreground tabular-nums">{entry.hint}</span>}
    </ContextMenuItem>
  );
}

/** A session's menu (`buildSessionMenu`) as the items of a right-click menu. */
export function SessionMenuEntries({ entries, onAction }: { entries: readonly SessionMenuEntry[]; onAction: (entryId: string) => void }) {
  return entries.map((entry, index) => {
    if (entry.kind === "separator") return <ContextMenuSeparator key={`separator-${index}`} />;
    if (entry.kind === "action") return <Action key={entry.id} entry={entry} onAction={onAction} />;
    const Icon = ICONS[entry.icon];
    return (
      <ContextMenuSub key={entry.id}>
        <ContextMenuSubTrigger disabled={entry.disabled} className="gap-2 text-xs">
          <Icon className="size-[15px]" />
          {entry.label}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {entry.children.map((child) => <Action key={child.id} entry={child} onAction={onAction} />)}
        </ContextMenuSubContent>
      </ContextMenuSub>
    );
  });
}
