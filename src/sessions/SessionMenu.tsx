import {
  Archive,
  ArchiveRestore,
  AlarmClock,
  AlarmClockOff,
  Circle,
  CircleCheck,
  CircleDot,
  GitFork,
  Pin,
  PinOff,
  ScanSearch,
  ScrollText,
  SquarePen,
  Trash2,
  Undo2,
} from "lucide-react";
import type { ComponentType, ReactNode } from "react";

import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/ui/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/ui/dropdown-menu";

import type { SessionMenuEntry, SessionMenuIcon } from "./sessionMenu.logic";

/**
 * One menu tree, drawn twice: the row's right-click menu and its hover button use different Radix item
 * components, so the entries are rendered through whichever set the caller passes.
 */

interface MenuPart {
  className?: string;
  children?: ReactNode;
}

interface MenuItemPart extends MenuPart {
  variant?: "default" | "destructive";
  disabled?: boolean;
  onSelect?: (event: Event) => void;
}

interface MenuSubTriggerPart extends MenuPart {
  disabled?: boolean;
}

interface MenuPrimitives {
  Item: ComponentType<MenuItemPart>;
  Separator: ComponentType<MenuPart>;
  Sub: ComponentType<MenuPart>;
  SubTrigger: ComponentType<MenuSubTriggerPart>;
  SubContent: ComponentType<MenuPart>;
}

// The two item components take the props of their own Radix primitive; they differ only in name here.
export const contextMenuPrimitives: MenuPrimitives = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
};

export const dropdownMenuPrimitives: MenuPrimitives = {
  Item: DropdownMenuItem as MenuPrimitives["Item"],
  Separator: DropdownMenuSeparator as MenuPrimitives["Separator"],
  Sub: DropdownMenuSub as MenuPrimitives["Sub"],
  SubTrigger: DropdownMenuSubTrigger as MenuPrimitives["SubTrigger"],
  SubContent: DropdownMenuSubContent as MenuPrimitives["SubContent"],
};

const ICONS: Record<SessionMenuIcon, ComponentType<{ className?: string }>> = {
  rename: SquarePen,
  pin: Pin,
  unpin: PinOff,
  snooze: AlarmClock,
  unsnooze: AlarmClockOff,
  settle: CircleCheck,
  unsettle: Undo2,
  read: CircleDot,
  unread: Circle,
  archive: Archive,
  unarchive: ArchiveRestore,
  fork: GitFork,
  review: ScanSearch,
  compact: ScrollText,
  delete: Trash2,
};

export function SessionMenuEntries({
  entries,
  onAction,
  primitives,
}: {
  entries: readonly SessionMenuEntry[];
  onAction: (entryId: string) => void;
  primitives: MenuPrimitives;
}) {
  const { Item, Separator, Sub, SubTrigger, SubContent } = primitives;
  return (
    <>
      {entries.map((entry, index) => {
        if (entry.kind === "separator") {
          return <Separator key={`separator-${index}`} />;
        }
        const Icon = ICONS[entry.icon];
        if (entry.kind === "submenu") {
          return (
            <Sub key={entry.id}>
              <SubTrigger disabled={entry.disabled} className="gap-2 text-xs">
                <Icon className="size-[15px]" />
                {entry.label}
              </SubTrigger>
              <SubContent>
                {entry.children.map((child) => {
                  const ChildIcon = ICONS[child.icon];
                  return (
                    <Item
                      key={child.id}
                      disabled={child.disabled}
                      onSelect={() => onAction(child.id)}
                      className="gap-2 text-xs"
                    >
                      <ChildIcon className="size-[15px]" />
                      <span className="truncate">{child.label}</span>
                      {child.hint && (
                        <span className="ml-auto shrink-0 text-subtle-foreground tabular-nums">{child.hint}</span>
                      )}
                    </Item>
                  );
                })}
              </SubContent>
            </Sub>
          );
        }
        return (
          <Item
            key={entry.id}
            variant={entry.destructive ? "destructive" : "default"}
            disabled={entry.disabled}
            onSelect={() => onAction(entry.id)}
            className="gap-2 text-xs"
          >
            <Icon className="size-[15px]" />
            {entry.label}
            {entry.hint && (
              <span className="ml-auto shrink-0 text-subtle-foreground tabular-nums">{entry.hint}</span>
            )}
          </Item>
        );
      })}
    </>
  );
}
