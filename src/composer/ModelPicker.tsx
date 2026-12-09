import { Check, ChevronDown, Search } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Switch } from "@/ui/switch";

import type { ChoiceRow, ModelChoice, PickerModel } from "./pickers";

/**
 * The composer's one control, as the old app drew it: a chip with the model and its thinking level, opening a
 * picker with the models of every harness under a search, then the thinking level, permissions and mode as rows of
 * choices. Picking a model of another harness moves the session to it.
 */

function matches(model: ModelChoice, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${model.name} ${model.id} ${model.harnessName}`.toLowerCase();
  return words.every((word) => hay.includes(word));
}

function SectionLabel({ children }: { children: string }) {
  return <div className="px-2 pb-1 text-[11px] font-medium text-subtle-foreground">{children}</div>;
}

function Segmented({ row }: { row: ChoiceRow }) {
  // Four modes at 12px do not fit one line in 348px; they wrap into two rather than truncating every label.
  const many = row.choices.length > 3;
  return (
    <div className="flex flex-col gap-1">
      <SectionLabel>{row.label}</SectionLabel>
      <div
        role="group"
        aria-label={row.label}
        className={cn("mx-1 flex rounded-md bg-muted p-[3px]", many && "flex-wrap gap-[3px]")}
      >
        {row.choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            aria-pressed={choice.value === row.value}
            disabled={choice.refusal !== undefined}
            title={choice.refusal}
            onClick={() => row.onPick(choice.value)}
            className={cn(
              "min-w-0 truncate rounded-sm px-2 py-1 text-xs outline-none transition-colors disabled:opacity-40",
              many ? "flex-1 basis-[calc(50%-2px)]" : "flex-1",
              choice.value === row.value
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {choice.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ModelPicker({ picker, disabled = false }: { picker: PickerModel; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const shown = picker.models.filter((model) => matches(model, query));

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Model: ${picker.modelName}${picker.effortName ? `, ${picker.effortName} thinking` : ""}`}
          className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs text-foreground/90 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent"
        >
          <span className="max-w-44 truncate">{picker.modelName}</span>
          {picker.effortName ? (
            <span className="shrink-0 rounded-sm bg-muted px-1 text-[10px] text-muted-foreground">
              {picker.effortName}
            </span>
          ) : null}
          <ChevronDown className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        collisionPadding={8}
        className="flex max-h-[min(78vh,520px)] w-[348px] flex-col gap-2 overflow-y-auto p-2"
      >
        <div className="flex h-8 items-center gap-2 rounded-md bg-muted px-2">
          <Search className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            aria-label="Search models"
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle-foreground"
          />
        </div>

        <div role="listbox" aria-label="Models" className="-mx-1 max-h-[260px] overflow-y-auto px-1">
          {shown.length === 0 ? (
            <p className="px-2 py-2 text-xs text-subtle-foreground">No models match.</p>
          ) : (
            shown.map((model, index) => {
              const selected = model.harness === picker.selected.harness && model.id === picker.selected.model;
              const heading = index === 0 || shown[index - 1].harness !== model.harness;
              return (
                <div key={`${model.harness}:${model.id}`}>
                  {heading ? (
                    <div className={cn(index > 0 && "pt-2")}>
                      <SectionLabel>{model.harnessName}</SectionLabel>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      picker.onPickModel(model);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent",
                      selected ? "text-foreground" : "text-foreground/85",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{model.name}</span>
                    {selected ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}
                  </button>
                </div>
              );
            })
          )}
        </div>

        {picker.rows.map((row) => (
          <div key={row.id} className="border-t pt-2">
            <Segmented row={row} />
          </div>
        ))}

        {picker.project ? (
          <div className="border-t pt-2">
            <SectionLabel>Project</SectionLabel>
            <div className="max-h-32 overflow-y-auto">
              {picker.project.choices.length === 0 ? (
                <p className="px-2 py-1 text-xs text-subtle-foreground">Add a project to start a session.</p>
              ) : (
                picker.project.choices.map((choice) => (
                  <button
                    key={choice.value}
                    type="button"
                    onClick={() => picker.project?.onPick(choice.value)}
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent"
                  >
                    <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                    {choice.value === picker.project?.value ? (
                      <Check className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </div>
        ) : null}

        {picker.toggles.length > 0 ? (
          <div className="flex items-center gap-4 border-t px-2 pt-2.5 pb-1">
            {picker.toggles.map((toggle) => (
              <label key={toggle.id} className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={toggle.checked}
                  disabled={toggle.disabled}
                  onCheckedChange={toggle.onChange}
                  aria-label={toggle.label}
                />
                {toggle.label}
              </label>
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
