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

/**
 * The permission chip, as the old composer had it: a lock, the mode, and the menu that changes it. A read-only
 * session gets the plain lock, auto the shield, and full access the open lock.
 */

const ICONS: Record<Permission, typeof Lock> = {
  "read-only": Lock,
  auto: ShieldCheck,
  "full-access": LockOpen,
};

export function PermissionChip({
  value,
  allowed,
  disabled,
  onPick,
}: {
  value: Permission | null;
  /** The modes the session's harness can run; the others stay listed but cannot be picked. */
  allowed?: readonly Permission[];
  disabled?: boolean;
  onPick: (permission: Permission) => void;
}) {
  const Icon = ICONS[value ?? "read-only"];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <ComposerChip aria-label="Permission mode">
          <Icon aria-hidden className="size-[15px] text-muted-foreground" />
          <span className="truncate">{value === null ? "Harness default" : permissionLabel(value)}</span>
          <ChevronDown aria-hidden className="size-[13px] text-subtle-foreground" />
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
              title={refused ? "Unavailable for this harness" : undefined}
              onSelect={() => onPick(permission)}
            >
              <ModeIcon aria-hidden className="size-[15px] text-muted-foreground" />
              <span className="flex-1">{permissionLabel(permission)}</span>
              {permission === value ? <Check aria-hidden className="size-[15px]" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
