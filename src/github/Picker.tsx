import { Check } from "lucide-react";
import { useState, type ReactElement } from "react";

import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

export interface PickerOption {
  value: string;
  label: string;
  /** A label's colour, drawn as a dot. */
  color?: string;
}

type Choosing =
  /** One choice, made at once; `none` is the row that takes it away. */
  | { selected: string; none?: string; onPick: (value: string) => void }
  /** Any number, handed over together when the list closes. */
  | { selected: string[]; onCommit: (values: string[]) => void };

/** The pane's searchable list of choices: the list's filters, and the labels, people and milestone of an item. */
export function Picker({ label, options, children, ...choosing }: {
  label: string;
  options: PickerOption[];
  /** The button that opens it. */
  children: ReactElement;
} & Choosing) {
  const [open, setOpen] = useState(false);
  /** What was ticked since the list opened; null until something is, so opening and closing it changes nothing. */
  const [draft, setDraft] = useState<string[] | null>(null);
  const many = "onCommit" in choosing;
  const chosen = many ? (draft ?? choosing.selected) : [choosing.selected];

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    setDraft(null);
    if (next || !many || draft === null) return;
    if (draft.length !== choosing.selected.length || draft.some((value) => !choosing.selected.includes(value))) choosing.onCommit(draft);
  };
  const pick = (value: string) => {
    if (many) return setDraft(chosen.includes(value) ? chosen.filter((other) => other !== value) : [...chosen, value]);
    choosing.onPick(value);
    setOpen(false);
  };
  // What is chosen stays on offer even when the repository no longer lists it.
  const known = new Set(options.map((option) => option.value));
  const rows = [
    ...(!many && choosing.none !== undefined ? [{ value: "", label: choosing.none }] : []),
    ...(many ? choosing.selected.filter((value) => !known.has(value)).map((value) => ({ value, label: value })) : []),
    ...options,
  ] as PickerOption[];

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} collisionPadding={8} className="w-[260px] p-0">
        <Command>
          <CommandInput aria-label={label} placeholder={label} />
          <CommandList className="max-h-[280px]">
            <CommandEmpty className="py-3 text-center text-[13px] text-subtle-foreground">Nothing matches</CommandEmpty>
            {rows.map((option) => (
              <CommandItem key={option.value} value={option.value || option.label} keywords={[option.label]} onSelect={() => pick(option.value)} className="text-[13.5px]">
                {option.color === undefined ? null : <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: option.color }} />}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {chosen.includes(option.value) ? <Check aria-label="Chosen" className="size-[15px]" /> : null}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
