import { Check } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";
import { CommandGroup, CommandInput, CommandItem } from "@/ui/command";
import { PopoverContent } from "@/ui/popover";

/**
 * What every chip around the message box opens (model, permission, device, project, branch): one surface, a search field
 * set into it, and rows that read alike, with an icon, a name, a line about it, and a check on the one in use.
 */

/** Rounded rows that light up a little; the one in use stays lit and carries the check. */
export const PICKER_ROW = "gap-3 rounded-lg px-2.5 py-2 text-[14px] max-md:py-2.5";

export function PickerContent({ className, ...props }: ComponentProps<typeof PopoverContent>) {
  return (
    <PopoverContent
      align="start"
      side="top"
      sideOffset={6}
      collisionPadding={8}
      className={cn(
        "flex max-h-[min(78vh,520px,var(--radix-popover-content-available-height))] w-[320px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-[14px] p-0 [&_[data-slot=command]]:bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

/** The search field at the top, a well in the surface rather than a line across it. */
export function PickerSearch({ className, ...props }: ComponentProps<typeof CommandInput>) {
  return (
    <div className="shrink-0 px-2 pt-2 pb-1 [&_[data-slot=command-input-wrapper]]:h-9 [&_[data-slot=command-input-wrapper]]:rounded-lg [&_[data-slot=command-input-wrapper]]:border-0 [&_[data-slot=command-input-wrapper]]:bg-foreground/5 [&_[data-slot=command-input-wrapper]]:px-2.5 max-md:[&_[data-slot=command-input-wrapper]]:h-11">
      <CommandInput aria-label={props.placeholder} className={cn("placeholder:text-subtle-foreground", className)} {...props} />
    </div>
  );
}

export function PickerGroup({ className, ...props }: ComponentProps<typeof CommandGroup>) {
  return <CommandGroup className={cn("px-2 py-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:text-[12.5px] [&_[cmdk-group-heading]]:text-subtle-foreground", className)} {...props} />;
}

/** A name and the line about it, for any row that has both. */
export function PickerText({ title, detail, selected = false, badge }: { title: ReactNode; detail?: ReactNode; selected?: boolean; badge?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="flex min-w-0 items-center gap-1.5 leading-5">
        <span className={cn("truncate", selected && "font-medium")}>{title}</span>
        {badge}
      </span>
      {detail == null ? null : <span className="flex min-w-0 items-center gap-1 text-[12.5px] leading-[1.35] text-subtle-foreground [&>span]:truncate">{typeof detail === "string" ? <span>{detail}</span> : detail}</span>}
    </span>
  );
}

export function PickerCheck() {
  return <Check aria-hidden className="size-4 shrink-0 text-foreground" />;
}

export function PickerRow({
  icon,
  title,
  detail,
  badge,
  selected = false,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof CommandItem>, "title"> & {
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  /** Beside the name: how many sessions are there, whether it is up. */
  badge?: ReactNode;
  selected?: boolean;
}) {
  return (
    <CommandItem className={cn(PICKER_ROW, "data-[selected=true]:bg-foreground/6", selected && "bg-foreground/4", className)} {...props}>
      {icon}
      <PickerText title={title} detail={detail} selected={selected} badge={badge} />
      {/* What else the row can do, then the check, so the checks line up down the list. */}
      {children}
      {selected ? <PickerCheck /> : null}
    </CommandItem>
  );
}

/** A line under the list for what is not a choice: adding a project, connecting a device, naming a worktree. */
export function PickerFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("shrink-0 border-t border-foreground/6 p-2", className)} {...props} />;
}

export function PickerAction({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn("flex w-full cursor-pointer items-center text-left text-muted-foreground outline-none transition-colors hover:bg-foreground/6 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:shrink-0", PICKER_ROW, className)}
      {...props}
    />
  );
}

/** A few choices side by side in one track, the picked one raised out of it. */
export function Segmented<T extends string>({ label, role, options, value, onPick, className }: {
  label: string;
  role: "tablist" | "radiogroup";
  options: readonly { id: T; label: ReactNode }[];
  value: T;
  onPick: (id: T) => void;
  className?: string;
}) {
  return (
    <div role={role} aria-label={label} className={cn("flex gap-0.5 rounded-lg bg-foreground/5 p-0.5", className)}>
      {options.map((option) => {
        const picked = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            data-touch="off"
            role={role === "tablist" ? "tab" : "radio"}
            aria-selected={role === "tablist" ? picked : undefined}
            aria-checked={role === "radiogroup" ? picked : undefined}
            onClick={() => onPick(option.id)}
            className={cn(
              "flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-[13px] whitespace-nowrap outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring max-md:h-9 [&_svg]:size-[14px] [&_svg]:shrink-0",
              picked ? "bg-foreground/10 font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
