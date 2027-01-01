import { ChevronDown, FolderLock, Lock, LockOpen, ShieldCheck } from "lucide-react";

import type { Permission } from "@/protocol/Permission";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { PERMISSIONS, permissionLabel } from "@/settings/settings.logic";

import { ComposerChip } from "@/components/ComposerChip";
import { PICKER_ROW, PickerCheck, PickerText } from "@/components/picker";
import { cn } from "@/lib/utils";
import { SwitchMark } from "@/ui/switch";

/**
 * The permission chip, as the old composer had it: a lock, the mode, and the menu that changes it. A read-only
 * session gets the plain lock, auto the shield, and full access the open lock.
 */

const ICONS: Record<Permission, typeof Lock> = {
  "read-only": Lock,
  auto: ShieldCheck,
  "full-access": LockOpen,
};

/** How far each mode lets the agent go, from safe to unguarded. */
const TONES: Record<Permission, string> = {
  "read-only": "text-info",
  auto: "text-success",
  "full-access": "text-warning",
};

const MEANING: Record<Permission, string> = {
  "read-only": "Looks and plans, changes nothing",
  auto: "Edits files, asks before risky steps",
  "full-access": "Does everything without asking",
};

export function PermissionChip({
  value,
  allowed,
  onPick,
  projectOnly,
  onProjectOnly,
}: {
  value: Permission | null;
  /** The modes the session's harness can run; the others stay listed but cannot be picked. */
  allowed?: readonly Permission[];
  onPick: (permission: Permission) => void;
  /** Whether the session may write only in its project. Left out where its host can't hold it to that. */
  projectOnly?: boolean;
  onProjectOnly?: (on: boolean) => void;
}) {
  const Icon = ICONS[value ?? "read-only"];
  const mode = value === null ? "Agent default" : permissionLabel(value);
  // Read-only changes nothing anywhere, so there is nothing to hold.
  const holdable = value !== "read-only";
  const held = projectOnly === true && holdable;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ComposerChip tone="ghost" aria-label="Permission mode" title={held ? `${mode}, writes only in this project` : mode} className="tight:px-0">
          <Icon
            aria-hidden
            className={cn(
              "size-4 shrink-0 tight:size-5",
              value === null ? "text-muted-foreground" : TONES[value],
            )}
          />
          <span className="truncate tight:sr-only">{mode}</span>
          {held ? <FolderLock aria-label="Writes only in this project" className="size-3.5 shrink-0 text-muted-foreground" /> : null}
          <ChevronDown aria-hidden className="size-3.5 text-subtle-foreground tight:hidden" />
        </ComposerChip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-[300px] rounded-xl p-2">
        {PERMISSIONS.map((permission) => {
          const ModeIcon = ICONS[permission];
          const refused = allowed !== undefined && !allowed.includes(permission);
          return (
            <DropdownMenuItem
              key={permission}
              disabled={refused}
              onSelect={() => onPick(permission)}
              className={cn(PICKER_ROW, "focus:bg-foreground/6", permission === value && "bg-foreground/4")}
            >
              <ModeIcon aria-hidden className={cn("size-4", refused ? "text-muted-foreground" : TONES[permission])} />
              <PickerText
                title={permissionLabel(permission)}
                detail={refused ? "Unavailable for this agent" : MEANING[permission]}
                selected={permission === value}
              />
              {permission === value ? <PickerCheck /> : null}
            </DropdownMenuItem>
          );
        })}
        {projectOnly === undefined ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              role="menuitemcheckbox"
              aria-checked={projectOnly}
              disabled={!holdable}
              onSelect={(event) => {
                // Stays open, so the switch is seen to move.
                event.preventDefault();
                onProjectOnly?.(!projectOnly);
              }}
              className={cn(PICKER_ROW, "focus:bg-foreground/6")}
            >
              <FolderLock aria-hidden className="size-4 text-muted-foreground" />
              <PickerText title="Only write in this project" detail={holdable ? "Plus caches, Git and agent files" : "Read-only already changes nothing"} />
              <SwitchMark size="sm" checked={projectOnly} />
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
