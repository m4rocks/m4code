import { ChevronDown, Lock, LockOpen, ShieldCheck } from "lucide-react";

import type { Permission } from "@/protocol/Permission";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { PERMISSIONS, permissionLabel } from "@/settings/settings.logic";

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
  disabled,
  onPick,
  className,
}: {
  value: Permission | null;
  disabled?: boolean;
  onPick: (permission: Permission) => void;
  className?: string;
}) {
  const Icon = ICONS[value ?? "read-only"];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          variant="outline"
          size="sm"
          aria-label="Permission mode"
          className={cn(
            "h-7 gap-1.5 rounded-md border-border bg-card px-2 text-[12.5px] font-normal text-foreground/90 shadow-none hover:bg-accent",
            className,
          )}
        >
          <Icon aria-hidden className="size-3.5 text-muted-foreground" />
          <span className="truncate">{value === null ? "Harness default" : permissionLabel(value)}</span>
          <ChevronDown aria-hidden className="size-3 text-subtle-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        {PERMISSIONS.map((permission) => {
          const ModeIcon = ICONS[permission];
          return (
            <DropdownMenuItem key={permission} onSelect={() => onPick(permission)}>
              <ModeIcon aria-hidden className="size-3.5 text-muted-foreground" />
              {permissionLabel(permission)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
