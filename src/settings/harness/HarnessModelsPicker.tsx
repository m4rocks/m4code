import { Check } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import { cn } from "@/lib/utils";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/ui/command";

import { HarnessLogo } from "@/components/HarnessLogo";
import { catalogIds, isTicked, pickerRows, tick } from "./harness.logic";
import { readHarnessModels, writeHarnessModels } from "./harnessApi";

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
  checking = false,
  modelsError = null,
}: {
  harness: Harness;
  /** The harness's name, for the empty note. */
  name: string;
  /** The tick list the page holds; `null` means every model is on. */
  picked: string[] | null;
  hostId?: string | null;
  onChanged: () => void;
  /** A background lookup of the agent's models is running now. */
  checking?: boolean;
  /** Why the last lookup failed, in words. The last known rows stay tickable. */
  modelsError?: string | null;
}) {
  // Asked again each time the picker opens.
  const { data, error } = useQuery({
    queryKey: ["harnessModels", hostId, harness],
    queryFn: () => readHarnessModels(harness, hostId),
    retry: false,
    gcTime: 0,
    refetchOnReconnect: false,
  });
  const [query, setQuery] = useState("");

  // A draft remembers the host value it was ticked against: the host's answer replaces it, not an effect.
  const base = picked === null ? "" : JSON.stringify(picked);
  const [draft, setDraft] = useState<{ base: string; list: string[] } | null>(null);
  // Dropped for good, so a list that later returns to `base` does not bring the old ticks back.
  if (draft !== null && draft.base !== base) setDraft(null);
  const ticked = draft !== null && draft.base === base ? draft.list : (picked ?? []);

  const catalog = useMemo(() => catalogIds(data ?? []), [data]);
  const visible = useMemo(() => pickerRows(data ?? [], query), [data, query]);

  const toggle = (id: string) => {
    const next = tick(ticked, catalog, id);
    // The last ticked model stays ticked; every other tick changes the count.
    if (next.length === ticked.length) return;
    const previous = draft;
    setDraft({ base, list: next });
    void writeHarnessModels(harness, next, hostId)
      .then(onChanged)
      .catch((error: unknown) => {
        setDraft(previous);
        toast.error("Those models were not saved", { description: String(error) });
      });
  };

  const note =
    error !== null
      ? `Couldn't read the models: ${String(error)}`
      : data === undefined
        ? modelsError === null
          ? checking
            ? "Checking models…"
            : "Loading models…"
          : null
        : data.length === 0
          ? modelsError === null
            ? checking
              ? "Checking models…"
              : `${name} lists its models once it is enabled.`
            : null
          : visible.length === 0
            ? "No models match."
            : null;
  const reason = modelsError === null ? "" : modelsError.endsWith(".") ? modelsError : `${modelsError}.`;
  const status =
    modelsError !== null
      ? `Couldn't refresh models: ${reason}${data !== undefined && data.length > 0 ? " Showing the last known list." : ""}`
      : checking && data !== undefined && data.length > 0
        ? "Checking models…"
        : null;

  return (
    // The rows are filtered here (every word must match), so the list shows them as they come.
    <Command shouldFilter={false} aria-label={`${name} models`}>
      <CommandInput aria-label="Filter models" placeholder="Filter models…" value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[260px]">
        {status === null ? null : (
          <p className={cn("px-3 py-2 text-[13px]", modelsError !== null ? "text-warning" : "text-subtle-foreground")}>{status}</p>
        )}
        <CommandGroup heading="Models in the picker">
          {visible.map((row) => {
            const on = isTicked(ticked, row.id);
            return (
              <CommandItem key={row.id} value={row.id} data-ticked={on} onSelect={() => toggle(row.id)}>
                <HarnessLogo harness={harness} size={11.5} mono={!on} className={on ? "text-primary" : "text-subtle-foreground"} />
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className={cn("truncate", on ? "font-medium" : "font-normal")}>{row.name}</span>
                  {row.offered ? null : <span className="text-[12.5px] text-subtle-foreground">No longer offered</span>}
                </span>
                {on ? <Check aria-hidden className="size-[13px] text-foreground" /> : null}
              </CommandItem>
            );
          })}
        </CommandGroup>
        {note === null ? null : (
          <p className={cn("px-3 py-2 text-[13px]", error === null ? "text-subtle-foreground" : "text-warning")}>{note}</p>
        )}
      </CommandList>
    </Command>
  );
}
