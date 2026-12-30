import { Braces, FileCode, MessageSquare } from "lucide-react";
import { useEffect, useRef } from "react";

import { SessionIcon } from "@/components/InlineBadge";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Kbd } from "@/ui/kbd";
import { ScrollArea } from "@/ui/scroll-area";
import { Spinner } from "@/ui/spinner";

import type { MenuInsert, MenuRow, TriggerKind } from "./composer.logic";

/** Each kind of row: the heading over its run, and the icon its chip will have. */
const SECTIONS: Record<MenuInsert["kind"], { heading: string; Icon: typeof FileCode | null }> = {
  text: { heading: "Commands", Icon: null },
  session: { heading: "Sessions", Icon: MessageSquare },
  file: { heading: "Files", Icon: FileCode },
  symbol: { heading: "Symbols", Icon: Braces },
};

/** A session mention carries the mark of the session's harness, or the generic square when it is not in the store. */
function SessionMark({ id }: { id: string }) {
  const harness = useAppStore((state) => state.threads[id]?.harness);
  return <SessionIcon harness={harness} size={14} className="shrink-0" fallbackClassName="size-3.5 shrink-0 text-muted-foreground" />;
}

/**
 * The slash and `@` menu, floating above the box. It is a listbox rather than a popover so the editor keeps focus:
 * the arrow keys, Enter and Escape never leave the text the user is typing in. `@` lists sessions and then files
 * (`@path:12-30` for lines), `@#name` code symbols.
 */
export function ComposerMenu({
  id = "composer-menu",
  kind,
  symbols,
  searching,
  pickKey,
  rows,
  index,
  onPick,
  onHighlight,
}: {
  id?: string;
  kind: TriggerKind;
  /** The `@#name` form, which lists code symbols rather than files and sessions. */
  symbols: boolean;
  /** The host has not answered for what is typed now. */
  searching: boolean;
  /** What picks the highlighted row. */
  pickKey: "Enter" | "Tab";
  rows: MenuRow[];
  index: number;
  onPick: (row: MenuRow) => void;
  onHighlight: (index: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const title = kind === "slash" ? "Commands" : symbols ? "Symbols" : "Sessions and files";
  // The host's kind of row is still on its way when none of it is here yet.
  const awaited = searching && !rows.some((row) => row.insert.kind === (symbols ? "symbol" : "file"));
  const sections = [...new Set(rows.map((row) => row.insert.kind))];

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-row="${index}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [index, rows.length]);

  return (
    <div className="absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10">
      <ScrollArea
        type="auto"
        className="max-h-[min(17rem,40dvh)]"
        viewportRef={listRef}
        viewportClassName="overscroll-contain scroll-py-1"
        onMouseDown={(event) => event.preventDefault()}
      >
        <div id={id} role="listbox" aria-label={title} className="p-1">
          {sections.map((section) => {
            const { heading, Icon } = SECTIONS[section];
            return (
              <div key={section} role="group" aria-label={heading}>
                <div aria-hidden="true" className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
                  {heading}
                </div>
                {rows.map((row, position) => {
                  if (row.insert.kind !== section) return null;
                  // Slash commands, file names and symbols stay whole while their description or path truncates;
                  // session titles can be full sentences, so they yield space to the short project label.
                  const truncateTitle = section === "session";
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
                        "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none",
                        position === index ? "bg-accent text-accent-foreground" : "text-foreground",
                      )}
                    >
                      {row.insert.kind === "session" ? (
                        <SessionMark id={row.insert.id} />
                      ) : Icon ? (
                        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : null}
                      <span
                        className={cn(
                          "truncate",
                          section === "text" && "font-mono",
                          truncateTitle ? "min-w-0 flex-1" : "max-w-full shrink-0",
                        )}
                      >
                        {row.title}
                      </span>
                      {row.subtitle ? (
                        <span
                          className={cn(
                            "truncate text-xs text-subtle-foreground",
                            truncateTitle ? "max-w-[40%] shrink-0" : "min-w-0 flex-1",
                          )}
                        >
                          {row.subtitle}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {awaited ? (
            <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              {symbols ? "Searching symbols…" : "Searching files…"}
            </div>
          ) : rows.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
              {kind === "slash" ? "No command matches." : symbols ? "No symbol matches." : "No session or file matches."}
            </div>
          ) : null}
        </div>
      </ScrollArea>
      {/* Hidden on a phone, which has none of these keys and little room. */}
      <div className="hidden items-center gap-3 border-t px-3 py-1 text-xs text-muted-foreground md:flex">
        {rows.length > 0 ? (
          <span className="flex items-center gap-1">
            <Kbd>{pickKey}</Kbd> add
          </span>
        ) : null}
        <span className="flex items-center gap-1">
          <Kbd>Esc</Kbd> close
        </span>
        {kind === "mention" ? (
          <span className="ms-auto truncate">
            <code>@#name</code> finds symbols, <code>@file:12</code> a line
          </span>
        ) : null}
      </div>
    </div>
  );
}
