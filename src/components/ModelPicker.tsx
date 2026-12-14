import { Bot, Check, ChevronDown } from "lucide-react";
import { useState } from "react";

import { ComposerChip } from "@/components/ComposerChip";
import { HarnessLogo } from "@/components/HarnessLogo";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Slider } from "@/ui/slider";

export interface ModelChoice {
  harness: Harness;
  harnessName: string;
  id: string;
  name: string;
}

export interface Choice {
  value: string;
  label: string;
}

export interface ChoiceRow {
  id: string;
  label: string;
  value: string;
  choices: Choice[];
  onPick: (value: string) => void;
}

export interface DefaultOption {
  label: string;
  selected: boolean;
  onPick: () => void;
}

export interface PickerModel {
  models: ModelChoice[];
  selected: { harness: Harness | null; model: string | null };
  /** The name on the button. */
  modelName: string;
  /** The short thinking level beside it, when the harness has one. */
  effortName: string | null;
  onPickModel: (choice: ModelChoice) => void;
  /** Optional top option that clears the model choice (e.g. "Harness default" or "Local summary"). */
  defaultOption?: DefaultOption | null;
  /** The thinking levels, lowest first, as the slider's steps; null when the harness has none. */
  thinking: ChoiceRow | null;
}

/** Every model of every harness that can run, keeping each harness's own model order. */
export function modelCatalog(
  harnesses: HarnessInfo[],
  own?: { harness: Harness; models: Array<[string, string]> },
): ModelChoice[] {
  return harnesses
    .filter((info) => info.enabled && info.problem === null)
    .flatMap((info) => {
      const models =
        own && own.harness === info.harness
          ? own.models
          : info.models.map((model) => [model.id, model.name] as [string, string]);
      return models.map(([id, name]) => ({ harness: info.harness, harnessName: info.name, id, name }));
    });
}

/** The choice `delta` steps from the current one, held at the ends; null when there is nowhere to go. */
export function stepChoice(row: ChoiceRow, delta: number): string | null {
  const at = row.choices.findIndex((choice) => choice.value === row.value);
  const next = Math.min(row.choices.length - 1, Math.max(0, (at === -1 ? 0 : at) + delta));
  const choice = row.choices[next];
  return choice === undefined || choice.value === row.value ? null : choice.value;
}

const DEFAULT_VALUE = "__model_default__";

/**
 * Shared searchable model picker used in the composer and Settings → Sessions: models grouped by harness
 * (up and down move, Enter picks), an optional default/clear option at the top, and an optional thinking slider
 * below.
 */

function SectionLabel({ children }: { children: string }) {
  return <div className="text-[12px] font-medium text-subtle-foreground">{children}</div>;
}

/** Half the thumb width (`size-4` = 16px in `ui/slider.tsx`), matching Radix Slider's in-bounds thumb offset. */
const SLIDER_THUMB_HALF_PX = 8;

/** CSS `left` value matching Radix Slider's thumb center for step `at` of `count`. */
function sliderStopLeft(at: number, count: number): string {
  const pct = count > 1 ? (at / (count - 1)) * 100 : 0;
  const offset = SLIDER_THUMB_HALF_PX * (1 - (2 * pct) / 100);
  if (Math.abs(offset) < 0.001) return `${pct}%`;
  return `calc(${pct}% ${offset > 0 ? "+" : "-"} ${Math.abs(offset).toFixed(3)}px)`;
}

/** The thinking levels as the steps of one slider, lowest on the left, with each step's name under it. */
function ThinkingSlider({ row }: { row: ChoiceRow }) {
  const index = Math.max(
    0,
    row.choices.findIndex((choice) => choice.value === row.value),
  );
  const count = row.choices.length;
  const last = count - 1;
  return (
    <div className="flex flex-col gap-2 px-1">
      <div className="flex items-center justify-between">
        <SectionLabel>{row.label}</SectionLabel>
        <span className="text-[12px] text-subtle-foreground">←/→ or drag</span>
      </div>
      <Slider
        aria-label={row.label}
        min={0}
        max={Math.max(0, last)}
        step={1}
        value={[index]}
        disabled={count < 2}
        className="*:has-[>[data-slot=slider-thumb]]:transition-[left] *:has-[>[data-slot=slider-thumb]]:duration-200 *:has-[>[data-slot=slider-thumb]]:ease-out *:has-[>[data-slot=slider-thumb]]:motion-reduce:transition-none **:data-[slot=slider-range]:transition-[left,right] **:data-[slot=slider-range]:duration-200 **:data-[slot=slider-range]:ease-out **:data-[slot=slider-range]:motion-reduce:transition-none"
        onValueChange={([next]) => {
          const choice = row.choices[next];
          if (choice && choice.value !== row.value) row.onPick(choice.value);
        }}
      />
      <div className="relative h-4 text-[12px] leading-4 text-subtle-foreground">
        {row.choices.map((choice, at) => {
          const position =
            at === 0
              ? { left: 0 }
              : at === last
                ? { right: 0 }
                : { left: sliderStopLeft(at, count) };
          return (
            <button
              key={choice.value}
              type="button"
              data-touch="off"
              disabled={count < 2}
              onClick={() => {
                if (choice.value !== row.value) row.onPick(choice.value);
              }}
              style={position}
              className={cn(
                "absolute top-0 cursor-pointer whitespace-nowrap transition-colors hover:text-foreground disabled:cursor-default",
                at > 0 && at < last && "-translate-x-1/2",
                at === index && "font-medium text-foreground",
              )}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The models grouped by harness, in the order the harnesses came. */
function byHarness(models: ModelChoice[]): ModelChoice[][] {
  const groups: ModelChoice[][] = [];
  for (const model of models) {
    const last = groups[groups.length - 1];
    if (last && last[0].harness === model.harness) last.push(model);
    else groups.push([model]);
  }
  return groups;
}

export function ModelPicker({
  picker,
  disabled = false,
  side = "top",
  align = "start",
  modal = false,
  appearance = "field",
  ariaLabel,
  className,
}: {
  picker: PickerModel;
  disabled?: boolean;
  side?: "top" | "bottom";
  align?: "start" | "end";
  /** Pass true when rendered inside a modal Dialog so wheel scrolling inside the list isn't blocked by the dialog. */
  modal?: boolean;
  /** `composer` renders a borderless ghost button that shrinks to icon-only on mobile; `field` keeps the outline. */
  appearance?: "field" | "composer";
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selectedKey = picker.defaultOption?.selected
    ? DEFAULT_VALUE
    : `${picker.selected.harness}:${picker.selected.model}`;
  const hasFooter = picker.thinking !== null;
  const isComposer = appearance === "composer";
  const isDisabled = disabled || (picker.models.length === 0 && !picker.defaultOption && picker.thinking === null);

  return (
    <Popover open={!isDisabled && open} onOpenChange={setOpen} modal={modal}>
      <PopoverTrigger asChild disabled={isDisabled}>
        <ComposerChip
          tone={isComposer ? "ghost" : "card"}
          aria-label={
            ariaLabel ?? `Model: ${picker.modelName}${picker.effortName ? `, ${picker.effortName} thinking` : ""}`
          }
          className={cn(isComposer && "max-md:px-0", className)}
        >
          {picker.selected.harness ? (
            <HarnessLogo
              harness={picker.selected.harness}
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground",
                isComposer && "max-md:size-[18px]",
              )}
            />
          ) : isComposer ? (
            <Bot className="size-3.5 shrink-0 text-muted-foreground max-md:size-[18px]" aria-hidden="true" />
          ) : null}
          <span className={cn("max-w-44 truncate", isComposer && "max-md:hidden")}>{picker.modelName}</span>
          {picker.effortName ? (
            <span
              className={cn(
                "shrink-0 rounded-sm bg-muted px-1 text-[11px] text-muted-foreground",
                isComposer && "max-md:hidden",
              )}
            >
              {picker.effortName}
            </span>
          ) : null}
          <ChevronDown
            className={cn("ms-auto size-[13px] shrink-0 text-subtle-foreground", isComposer && "max-md:hidden")}
            aria-hidden="true"
          />
        </ComposerChip>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        side={side}
        collisionPadding={8}
        // Never taller than the room the popover has, so the slider under the list stays on screen; the list gives way.
        className={cn(
          "flex max-h-[min(78vh,520px,var(--radix-popover-content-available-height))] w-[340px] max-w-[calc(100vw-1rem)] flex-col gap-3 p-0",
          hasFooter && "pb-3",
        )}
      >
        <Command
          // The list is filtered on the model's name, id and harness, so "codex gpt" finds GPT under Codex.
          filter={(value, search, keywords = []) => {
            const words = search.toLowerCase().split(/\s+/).filter(Boolean);
            const hay = [value, ...keywords].join(" ").toLowerCase();
            return words.every((word) => hay.includes(word)) ? 1 : 0;
          }}
          defaultValue={selectedKey}
          className={cn("min-h-0 flex-1 bg-transparent", hasFooter && "rounded-b-none")}
          // Up and down move through the models; left and right step the thinking level, as the old picker did.
          onKeyDown={(event) => {
            const thinking = picker.thinking;
            if (thinking === null || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
            event.preventDefault();
            const next = stepChoice(thinking, event.key === "ArrowLeft" ? -1 : 1);
            if (next !== null) thinking.onPick(next);
          }}
        >
          <CommandInput placeholder="Search models" aria-label="Search models" />
          <CommandList className="max-h-[300px] min-h-0 flex-1">
            <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">No models match.</CommandEmpty>
            {picker.defaultOption ? (
              <CommandGroup>
                <CommandItem
                  value={DEFAULT_VALUE}
                  keywords={[picker.defaultOption.label]}
                  onSelect={() => {
                    picker.defaultOption?.onPick();
                    setOpen(false);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{picker.defaultOption.label}</span>
                  {picker.defaultOption.selected ? <Check className="size-[15px]" aria-hidden="true" /> : null}
                </CommandItem>
              </CommandGroup>
            ) : null}
            {byHarness(picker.models).map((group) => (
              <CommandGroup key={group[0].harness} heading={group[0].harnessName}>
                {group.map((model) => {
                  const key = `${model.harness}:${model.id}`;
                  return (
                    <CommandItem
                      key={key}
                      value={key}
                      keywords={[model.name, model.id, model.harnessName]}
                      onSelect={() => {
                        picker.onPickModel(model);
                        setOpen(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{model.name}</span>
                      {key === selectedKey ? <Check className="size-[15px]" aria-hidden="true" /> : null}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>

        {picker.thinking ? (
          // A rule ends the scrolling list above, so its last heading never runs into the slider.
          <div className="border-t border-border px-3 pt-3">
            <ThinkingSlider row={picker.thinking} />
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
