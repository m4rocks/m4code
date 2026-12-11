import { Check } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";
import { cn } from "@/lib/utils";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/ui/command";

import { HarnessLogo } from "@/components/HarnessLogo";
import { catalogIds, pickerRows, tick } from "./harness.logic";
import { readHarnessModels, writeHarnessModels } from "./harnessApi";

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, at) => id === b[at]);
}

/**
 * The models picker: a search box and rows that tick and untick without closing (arrow keys move, Enter ticks), drawn
 * inside the popover its row opens. The last ticked model stays ticked, and a model the adapter stopped offering
 * stays listed so it can be unticked. The host holds the same two rules (`harness.setModels`).
 */
export function HarnessModelsPicker({
  harness,
  name,
  picked,
  hostId,
  onChanged,
}: {
  harness: Harness;
  /** The harness's name, for the empty note. */
  name: string;
  /** The tick list the page holds; `null` means every model is on. */
  picked: string[] | null;
  hostId?: string | null;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<HarnessModelRow[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  // A draft remembers the host value it was ticked against: the host's answer replaces it, not an effect.
  const base = picked === null ? "" : JSON.stringify(picked);
  const [draft, setDraft] = useState<{ base: string; list: string[] } | null>(null);
  const ticked = draft !== null && draft.base === base ? draft.list : (picked ?? []);

  useEffect(() => {
    let live = true;
    readHarnessModels(harness, hostId)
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
  }, [harness, hostId]);

  const catalog = useMemo(() => catalogIds(rows ?? []), [rows]);
  const visible = useMemo(() => pickerRows(rows ?? [], query), [rows, query]);

  const toggle = (id: string) => {
    const next = tick(ticked, catalog, id);
    if (sameList(next, ticked)) return;
    const previous = draft;
    setDraft({ base, list: next });
    const write = hostId ? writeHarnessModels(harness, next, hostId) : writeHarnessModels(harness, next);
    void write
      .then(() => onChanged())
      .catch((error: unknown) => {
        setDraft(previous);
        toast.error("Those models were not saved", { description: String(error) });
      });
  };

  const note =
    failure !== null
      ? `Couldn't read the models: ${failure}`
      : rows === null
        ? "Loading models…"
        : rows.length === 0
          ? `${name} lists its models once it is enabled.`
          : visible.length === 0
            ? "No models match."
            : null;

  return (
    // The rows are filtered here (every word must match), so the list shows them as they come.
    <Command shouldFilter={false} aria-label={`${name} models`}>
      <CommandInput aria-label="Filter models" placeholder="Filter models…" value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[260px]">
        <CommandGroup heading="Models in the picker">
          {visible.map((row) => {
            const on = ticked.length === 0 || ticked.includes(row.id);
            return (
              <CommandItem key={row.id} value={row.id} data-ticked={on} onSelect={() => toggle(row.id)}>
                <HarnessLogo harness={harness} size={11.5} mono={!on} className={on ? "text-primary" : "text-subtle-foreground"} />
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className={cn("truncate", on ? "font-medium" : "font-normal")}>{row.name}</span>
                  {row.offered ? null : <span className="text-[12px] text-subtle-foreground">No longer offered</span>}
                </span>
                {on ? <Check aria-hidden className="size-[13px] text-foreground" /> : null}
              </CommandItem>
            );
          })}
        </CommandGroup>
        {note === null ? null : (
          <p className={cn("px-3 py-2 text-[12.5px]", failure === null ? "text-subtle-foreground" : "text-warning")}>{note}</p>
        )}
      </CommandList>
    </Command>
  );
}
