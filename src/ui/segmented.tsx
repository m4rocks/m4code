import { useRef, type ReactNode } from "react";

import { cn } from "@/lib/utils";

/** A few choices side by side in one track, the picked one raised out of it. */
export function Segmented<T extends string>({ label, role, options, value, onPick, className }: {
  label: string;
  role: "tablist" | "radiogroup";
  options: readonly { id: T; label: ReactNode }[];
  value: T;
  onPick: (id: T) => void;
  className?: string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  const move = (nextIndex: number) => {
    const option = options[nextIndex];
    if (!option) return;
    onPick(option.id);
    buttons.current[nextIndex]?.focus();
  };

  return (
    <div role={role} aria-label={label} className={cn("grid auto-cols-fr grid-flow-col gap-0.5 rounded-lg bg-foreground/5 p-0.5", className)}>
      {options.map((option, index) => {
        const picked = option.id === value;
        return (
          <button
            key={option.id}
            ref={(node) => {
              buttons.current[index] = node;
            }}
            type="button"
            data-touch="off"
            tabIndex={picked ? 0 : -1}
            role={role === "tablist" ? "tab" : "radio"}
            aria-selected={role === "tablist" ? picked : undefined}
            aria-checked={role === "radiogroup" ? picked : undefined}
            onClick={() => onPick(option.id)}
            onKeyDown={(event) => {
              if (options.length === 0) return;
              if (event.key === "ArrowRight") {
                event.preventDefault();
                move((index + 1) % options.length);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                move((index - 1 + options.length) % options.length);
              } else if (event.key === "Home") {
                event.preventDefault();
                move(0);
              } else if (event.key === "End") {
                event.preventDefault();
                move(options.length - 1);
              }
            }}
            className={cn(
              "flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-2sm whitespace-nowrap outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring max-md:h-9 [&_svg]:size-3.5 [&_svg]:shrink-0",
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
