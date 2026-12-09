import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { Input } from "@/ui/input";

import { useFind } from "./find";

/**
 * Find in session's bar, over the conversation: the field, how many matches, and the two steps. Ctrl+F opens it from
 * anywhere in the session; Esc closes it before the session's own Esc does.
 */
export function FindBar() {
  const open = useFind((state) => state.open);
  const query = useFind((state) => state.query);
  const cursor = useFind((state) => state.cursor);
  const count = useFind((state) => state.count);
  const setQuery = useFind((state) => state.setQuery);
  const step = useFind((state) => state.step);
  const close = useFind((state) => state.close);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  if (!open) return null;

  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b border-panel-border bg-background p-2">
      <Input
        ref={field}
        aria-label="Find in session"
        placeholder="Find in session"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            close();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
        className="h-[26px] flex-1 text-[12.5px]"
      />
      <span className="shrink-0 tabular-nums text-[11.5px] text-muted-foreground">
        {count === 0 ? "0 matches" : `${cursor + 1} of ${count}`}
      </span>
      <button
        type="button"
        aria-label="Previous match"
        disabled={count === 0}
        onClick={() => step(-1)}
        className="grid size-[22px] cursor-pointer place-items-center rounded-[6px] text-muted-foreground outline-none hover:bg-row-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
      >
        <ChevronUp aria-hidden className="size-[14px]" />
      </button>
      <button
        type="button"
        aria-label="Next match"
        disabled={count === 0}
        onClick={() => step(1)}
        className="grid size-[22px] cursor-pointer place-items-center rounded-[6px] text-muted-foreground outline-none hover:bg-row-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
      >
        <ChevronDown aria-hidden className="size-[14px]" />
      </button>
      <button
        type="button"
        aria-label="Close find"
        onClick={close}
        className="grid size-[22px] cursor-pointer place-items-center rounded-[6px] text-muted-foreground outline-none hover:bg-row-hover hover:text-foreground"
      >
        <X aria-hidden className="size-[14px]" />
      </button>
    </div>
  );
}
