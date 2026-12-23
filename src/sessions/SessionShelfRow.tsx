import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/utils";

import type { SessionShelf } from "./sessionList.logic";

const SHELF_LABEL: Record<SessionShelf, string> = {
  snoozed: "Snoozed",
  closed: "Closed",
};

/** A shelf header for the sessions tucked away at the foot of the list, folded until asked for. */
export function SessionShelfRow({ shelf, count, expanded, onToggle }: {
  shelf: SessionShelf;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      data-shelf={shelf}
      onClick={onToggle}
      className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[12.5px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="shrink-0">{SHELF_LABEL[shelf]}</span>
      <span data-shelf-count className="ms-auto shrink-0 tabular-nums">{count}</span>
      <ChevronDown
        aria-hidden
        className={cn("size-[13px] shrink-0 transition-transform", !expanded && "-rotate-90")}
      />
    </button>
  );
}
