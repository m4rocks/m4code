import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { isImeKey } from "@/lib/ime";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from "@/ui/input-group";
import { Reveal } from "@/ui/reveal";

import { useFind } from "./useFind";

/**
 * Find in session's bar, over the conversation: the field, how many matches, and the two steps. Ctrl+F opens it from
 * anywhere in the session; Esc closes it before the session's own Esc does.
 */
export function FindBar() {
  const { open, query, cursor, count, setQuery, step, close } = useFind();
  const field = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      field.current?.focus();
    } else if (bar.current?.contains(document.activeElement)) {
      // Closing leaves the bar inert while it folds away: let go of the field or a button now, not later.
      (document.activeElement as HTMLElement).blur();
    }
  }, [open]);

  return (
    <div ref={bar} className="shrink-0">
      <Reveal>
        {open ? (
          <div className="bg-background px-3 pt-2 pb-1">
            <InputGroup className="h-8 bg-card">
              <InputGroupInput
                ref={field}
                aria-label="Find in session"
                placeholder="Find in session"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeKey(event.nativeEvent)) return;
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
                className="text-sm"
              />
              <InputGroupAddon align="inline-end">
                <InputGroupText className="text-2sm tabular-nums">
                  {count === 0 ? "0 matches" : `${cursor + 1} of ${count}`}
                </InputGroupText>
                <InputGroupButton aria-label="Previous match" disabled={count === 0} onClick={() => step(-1)}>
                  <ChevronUp aria-hidden />
                </InputGroupButton>
                <InputGroupButton aria-label="Next match" disabled={count === 0} onClick={() => step(1)}>
                  <ChevronDown aria-hidden />
                </InputGroupButton>
                <InputGroupButton aria-label="Close find" onClick={close}>
                  <X aria-hidden />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </div>
        ) : null}
      </Reveal>
    </div>
  );
}
