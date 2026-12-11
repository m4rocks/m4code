import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/utils";

import type { SessionShelf, SessionShelfRow as ShelfRow } from "./sessionList.logic";

const SHELF_LABEL: Record<SessionShelf, string> = {
  done: "Done",
  snoozed: "Snoozed",
  archived: "Archived",
};

/** A shelf header for the sessions tucked away at the foot of the list, folded until asked for. */
export function SessionShelfRow({ row, onToggle }: { row: ShelfRow; onToggle: (shelf: SessionShelf) => void }) {
  return (
    <button
      type="button"
      aria-expanded={row.expanded}
      data-shelf={row.shelf}
      onClick={() => onToggle(row.shelf)}
      className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[12px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="shrink-0">{SHELF_LABEL[row.shelf]}</span>
      <span aria-hidden className="h-px min-w-2 flex-1 bg-border" />
      <span data-shelf-count className="shrink-0 tabular-nums">{row.count}</span>
      <ChevronDown
        aria-hidden
        className={cn("size-[13px] shrink-0 transition-transform", !row.expanded && "-rotate-90")}
      />
    </button>
  );
}
