import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from "@/ui/input-group";

import { useFind } from "./useFind";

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
    <div className="shrink-0 border-b border-panel-border bg-background p-2">
      <InputGroup className="h-8">
        <InputGroupInput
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
          className="text-[13.5px]"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText className="text-[12.5px] tabular-nums">
            {count === 0 ? "0 matches" : `${cursor + 1} of ${count}`}
          </InputGroupText>
          <InputGroupButton size="icon-xs" aria-label="Previous match" disabled={count === 0} onClick={() => step(-1)}>
            <ChevronUp aria-hidden />
          </InputGroupButton>
          <InputGroupButton size="icon-xs" aria-label="Next match" disabled={count === 0} onClick={() => step(1)}>
            <ChevronDown aria-hidden />
          </InputGroupButton>
          <InputGroupButton size="icon-xs" aria-label="Close find" onClick={close}>
            <X aria-hidden />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
