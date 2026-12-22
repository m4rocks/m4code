import { Check, ChevronDown, Lock, LockOpen, ShieldCheck } from "lucide-react";

import type { Permission } from "@/protocol/Permission";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { PERMISSIONS, permissionLabel } from "@/settings/settings.logic";

import { ComposerChip } from "@/components/ComposerChip";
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

export function PermissionChip({
  value,
  allowed,
  disabled,
  compact = false,
  onPick,
}: {
  value: Permission | null;
  /** The modes the session's harness can run; the others stay listed but cannot be picked. */
  allowed?: readonly Permission[];
  disabled?: boolean;
  /** In a phone's toolbar beside other chips: just its lock, whose shape and colour say the mode. */
  compact?: boolean;
  onPick: (permission: Permission) => void;
}) {
  const Icon = ICONS[value ?? "read-only"];
  const mode = value === null ? "Agent default" : permissionLabel(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <ComposerChip tone="ghost" aria-label="Permission mode" title={mode} className="max-md:px-0">
          <Icon
            aria-hidden
            className={cn(
              "size-[15px] max-md:size-[18px]",
              value === null ? "text-muted-foreground" : TONES[value],
            )}
          />
          <span className={cn("truncate max-md:max-w-24", compact && "sr-only")}>{mode}</span>
          <ChevronDown aria-hidden className="size-[13px] text-subtle-foreground max-md:hidden" />
        </ComposerChip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        {PERMISSIONS.map((permission) => {
          const ModeIcon = ICONS[permission];
          const refused = allowed !== undefined && !allowed.includes(permission);
          return (
            <DropdownMenuItem
              key={permission}
              disabled={refused}
              title={refused ? "Unavailable for this agent" : undefined}
              onSelect={() => onPick(permission)}
            >
              <ModeIcon aria-hidden className={cn("size-[15px]", refused ? "text-muted-foreground" : TONES[permission])} />
              <span className="flex-1">{permissionLabel(permission)}</span>
              {permission === value ? <Check aria-hidden className="size-[15px]" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
