import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/input";

import { HarnessLogo } from "./HarnessLogo";
import { catalogIds, pickerRows, tick } from "./harness.logic";
import { readHarnessModels, writeHarnessModels } from "./harnessApi";

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, at) => id === b[at]);
}

/**
 * The models picker of the old app: a 348px panel under the row, a search box, and rows that tick and untick without
 * closing. The last ticked model stays ticked, and a model the adapter stopped offering stays listed so it can be
 * unticked. The host holds the same two rules (`harness.setModels`).
 */
export function HarnessModelsPicker({
  harness,
  name,
  picked,
  onClose,
  onChanged,
}: {
  harness: Harness;
  /** The harness's name, for the empty note. */
  name: string;
  /** The tick list the page holds; `null` means every model is on. */
  picked: string[] | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<HarnessModelRow[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const list = useRef<HTMLDivElement | null>(null);

  // A draft remembers the host value it was ticked against: the host's answer replaces it, not an effect.
  const base = picked === null ? "" : JSON.stringify(picked);
  const [draft, setDraft] = useState<{ base: string; list: string[] } | null>(null);
  const ticked = draft !== null && draft.base === base ? draft.list : (picked ?? []);

  useEffect(() => {
    let live = true;
    readHarnessModels(harness)
      .then((next) => {
        if (!live) return;
        setRows(next);
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (!live) return;
        setRows([]);
        setFailure(String(error));
      });
    return () => {
      live = false;
    };
  }, [harness]);

  const catalog = useMemo(() => catalogIds(rows ?? []), [rows]);
  const visible = useMemo(() => pickerRows(rows ?? [], query), [rows, query]);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${highlighted}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  const toggle = (id: string) => {
    const next = tick(ticked, catalog, id);
    if (sameList(next, ticked)) return;
    const previous = draft;
    setDraft({ base, list: next });
    void writeHarnessModels(harness, next)
      .then(() => onChanged())
      .catch((error: unknown) => {
        setDraft(previous);
        toast.error("Those models were not saved", { description: String(error) });
      });
  };

  const step = (by: number) => {
    if (visible.length === 0) return;
    setHighlighted((current) => (current + by + visible.length) % visible.length);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      step(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      step(-1);
    } else if (event.key === "Enter") {
      const row = visible[highlighted];
      if (row !== undefined) {
        event.preventDefault();
        toggle(row.id);
      }
    }
  };

  return (
    <>
      <div className="fixed inset-0 z-40" aria-hidden onClick={onClose} />
      <div
        role="dialog"
        aria-label={`${name} models`}
        className="absolute top-full right-[14px] z-50 mt-1 flex max-h-[70vh] w-[348px] flex-col gap-2 rounded-[10px] border border-panel-border bg-popover p-[11px] shadow-lg"
      >
        <div className="flex items-center justify-between gap-2 px-0.5">
          <span className="text-[10.5px] font-semibold text-subtle-foreground uppercase">Models in the picker</span>
          <span className="flex items-center gap-1">
            <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-panel-border bg-secondary px-1 text-[10.5px] font-medium text-muted-foreground">
              Esc
            </kbd>
            <span className="text-[10.5px] text-subtle-foreground">close</span>
          </span>
        </div>

        <Input
          autoFocus
          aria-label="Filter models"
          placeholder="Filter models…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlighted(0);
          }}
          onKeyDown={onKeyDown}
          className="h-7 text-[12px]"
        />

        <div ref={list} className="flex max-h-[260px] min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
          {visible.map((row, index) => {
            const on = ticked.length === 0 || ticked.includes(row.id);
            return (
              <button
                key={row.id}
                type="button"
                data-index={index}
                aria-pressed={on}
                onMouseEnter={() => setHighlighted(index)}
                onClick={() => toggle(row.id)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md border border-transparent px-2 py-[5px] text-left text-[12.5px] text-foreground outline-none",
                  index === highlighted && "bg-secondary-hover",
                )}
              >
                <HarnessLogo
                  harness={harness}
                  size={11.5}
                  className={on ? "text-primary" : "text-subtle-foreground"}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className={cn("truncate", on ? "font-medium" : "font-normal")}>{row.name}</span>
                  {row.offered ? null : <span className="text-[11px] text-subtle-foreground">No longer offered</span>}
                </span>
                {on ? <Check aria-hidden className="size-3 shrink-0 text-foreground" /> : null}
              </button>
            );
          })}

          {failure === null ? null : (
            <p className="px-2 py-2 text-[11px] text-warning">Couldn't read the models: {failure}</p>
          )}
          {failure !== null ? null : rows === null ? (
            <p className="px-2 py-2 text-[11px] text-subtle-foreground">Loading models…</p>
          ) : rows.length === 0 ? (
            <p className="px-2 py-2 text-[11.5px] text-subtle-foreground">{name} lists its models once it is enabled.</p>
          ) : visible.length === 0 ? (
            <p className="px-2 py-2 text-[11.5px] text-subtle-foreground">No models match.</p>
          ) : null}
        </div>
      </div>
    </>
  );
}
