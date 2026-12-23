import { ChevronDown, Lock, LockOpen, ShieldCheck } from "lucide-react";

import type { Permission } from "@/protocol/Permission";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { PERMISSIONS, permissionLabel } from "@/settings/settings.logic";

import { ComposerChip } from "@/components/ComposerChip";
import { PICKER_ROW, PickerCheck, PickerText } from "@/components/picker";
import { cn } from "@/lib/utils";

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
}: {
  value: Permission | null;
  /** The modes the session's harness can run; the others stay listed but cannot be picked. */
  allowed?: readonly Permission[];
  onPick: (permission: Permission) => void;
}) {
  const Icon = ICONS[value ?? "read-only"];
  const mode = value === null ? "Agent default" : permissionLabel(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ComposerChip tone="ghost" aria-label="Permission mode" title={mode} className="tight:px-0">
          <Icon
            aria-hidden
            className={cn(
              "size-[15px] shrink-0 tight:size-[18px]",
              value === null ? "text-muted-foreground" : TONES[value],
            )}
          />
          <span className="truncate tight:sr-only">{mode}</span>
          <ChevronDown aria-hidden className="size-[13px] text-subtle-foreground tight:hidden" />
        </ComposerChip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-[300px] rounded-[14px] p-2">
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
