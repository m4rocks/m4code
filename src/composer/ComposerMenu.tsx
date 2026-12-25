import { useEffect, useRef } from "react";

import { cn } from "@/lib/utils";
import { ScrollArea } from "@/ui/scroll-area";

import type { MenuRow, TriggerKind } from "./composer.logic";

/**
 * The slash and `@` menu, floating above the box. It is a listbox rather than a popover so the editor keeps focus:
 * the arrow keys, Enter and Escape never leave the text the user is typing in. `@` lists files (`@path:12-30` for
 * lines) and sessions, `@#name` code symbols.
 */
export function ComposerMenu({
  id = "composer-menu",
  kind,
  symbols,
  rows,
  index,
  onPick,
  onHighlight,
}: {
  id?: string;
  kind: TriggerKind;
  /** The `@#name` form, which lists code symbols rather than files and sessions. */
  symbols: boolean;
  rows: MenuRow[];
  index: number;
  onPick: (row: MenuRow) => void;
  onHighlight: (index: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const title = kind === "slash" ? "Commands" : symbols ? "Symbols" : "Files and sessions";

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-row="${index}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [index, rows.length]);

  return (
    <div className="absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10">
      <div className="flex items-center justify-between border-b px-2.5 py-1 text-xs text-muted-foreground">
        <span>{title}</span>
        <span className="tabular-nums text-subtle-foreground">{rows.length}</span>
      </div>
      <ScrollArea
        type="auto"
        className="max-h-60"
        viewportRef={listRef}
        viewportClassName="overscroll-contain scroll-py-1"
        onMouseDown={(event) => event.preventDefault()}
      >
        <div
          id={id}
          role="listbox"
          aria-label={title}
          className="p-1"
        >
          {rows.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
              {kind === "slash" ? "No command matches." : symbols ? "No symbol matches." : "No file or session matches."}
            </div>
          ) : (
            rows.map((row, position) => {
              // Slash commands, file names and symbols stay whole while their description or path truncates;
              // session titles can be full sentences, so they yield space to the short `session · project` label.
              const truncateTitle = row.insert.kind === "session";
              return (
                <button
                  key={row.key}
                  type="button"
                  role="option"
                  id={`${id}-row-${position}`}
                  aria-selected={position === index}
                  data-row={position}
                  // The pointer picks without blurring, so the caret stays where the trigger was typed.
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onPick(row);
                  }}
                  onMouseEnter={() => onHighlight(position)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none",
                    position === index ? "bg-accent text-accent-foreground" : "text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "truncate font-mono",
                      truncateTitle ? "min-w-0" : "max-w-full shrink-0",
                    )}
                  >
                    {row.title}
                  </span>
                  {row.subtitle ? (
                    <span
                      className={cn(
                        "truncate text-subtle-foreground",
                        truncateTitle ? "max-w-[40%] shrink-0" : "min-w-0 flex-1",
                      )}
                    >
                      {row.subtitle}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
