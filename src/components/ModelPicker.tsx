import { Bot, ChevronDown, Star } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ComposerChip } from "@/components/ComposerChip";
import { HarnessLogo } from "@/components/HarnessLogo";
import { PICKER_ROW, PickerCheck, PickerContent, PickerFooter, PickerGroup, PickerSearch } from "@/components/picker";
import { agentRoom, roomLabel } from "@/context/usage.logic";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useAppStore } from "@/runtime/store";
import { wakeTimeLabel } from "@/sessions/sessionList.logic";
import {
  encodeModel,
  FAVORITE_MODELS_PATH,
  favoriteModelsSetting,
  settingChoice,
  toggledFavoriteModel,
} from "@/settings/settings.logic";
import { writeSetting } from "@/settings/writer";
import { Command, CommandEmpty, CommandItem, CommandList } from "@/ui/command";
import { Popover, PopoverTrigger } from "@/ui/popover";
import { Slider } from "@/ui/slider";

export interface ModelChoice {
  harness: Harness;
  harnessName: string;
  id: string;
  name: string;
  /** A background lookup of this agent's models is running now. */
  checking?: boolean;
  /** Why the last lookup failed, in words; these are still the last known models. */
  modelsError?: string | null;
  /** The agent's CLI says it is signed out; its models stay pickable so the composer can offer sign-in. */
  signedOut?: boolean;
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
  /** The model the option stands for, so its row carries the same harness logo and detail as the model rows. */
  model?: { harness: Harness; name: string } | null;
}

export interface PickerModel {
  models: ModelChoice[];
  /** The usage windows of the device the choice is for, so each agent says what it has left; none leaves that out. */
  usage?: UsageWindow[];
  /** The windows the agent headings show when Settings limits an agent to one model group; `usage` otherwise. */
  shownUsage?: UsageWindow[];
  selected: { harness: Harness | null; model: string | null };
  /** The name on the button. */
  modelName: string;
  /** The short thinking level beside it, when the harness has one. */
  effortName: string | null;
  onPickModel: (choice: ModelChoice) => void;
  /** Optional top option(s) that clear or disable the model choice (e.g. "Harness default", "Settings default", "Automatic", "None"). */
  defaultOption?: DefaultOption | readonly DefaultOption[] | null;
  /** The slider steps; empty keeps a disabled slider visible. Null omits the effort control entirely. */
  thinking: ChoiceRow | null;
}

/**
 * The lowercased text a model is searched by (harness, name and id), worked out once per distinct model and
 * remembered here, so filtering the list on each keystroke never rebuilds it. Kept off the model objects
 * themselves: they are plain data compared by value elsewhere.
 */
const searchTextByKey = new Map<string, string>();

export function modelSearchText(model: ModelChoice): string {
  const key = `${model.harness}\u0000${model.id}\u0000${model.name}\u0000${model.harnessName}`;
  let text = searchTextByKey.get(key);
  if (text === undefined) {
    text = `${model.harnessName} ${model.name} ${model.id} ${model.harness}:${model.id}`.toLowerCase();
    if (searchTextByKey.size > 512) searchTextByKey.clear();
    searchTextByKey.set(key, text);
  }
  return text;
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
      const checking = info.checking === true;
      const modelsError = info.modelsError ?? null;
      const signedOut = info.signedOut;
      return models.map(([id, name]) => {
        const choice: ModelChoice = { harness: info.harness, harnessName: info.name, id, name, checking, modelsError, signedOut };
        // Precompute the model's search text now, once, rather than on every keystroke of the picker's filter.
        modelSearchText(choice);
        return choice;
      });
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

/** Whether the picker has nothing left to offer. */
export function modelPickerDisabled(picker: Pick<PickerModel, "models" | "defaultOption" | "thinking">): boolean {
  const topOptions = [picker.defaultOption ?? []].flat();
  return picker.models.length === 0 && topOptions.length === 0 && picker.thinking === null;
}

/**
 * Shared searchable model picker used in the composer and Settings → Sessions: models grouped by harness
 * (up and down move, Enter picks), an optional default/clear option at the top, and an optional thinking slider
 * below.
 */

function SectionLabel({ children }: { children: string }) {
  return <div className="text-xs font-medium text-subtle-foreground">{children}</div>;
}

/** A harness's mark in the list or on the chip, at the size the picker draws it. */
const MARK_CLASS = "size-3.5 shrink-0 text-muted-foreground";

/** Half the thumb width (the picker's `size-5` = 20px thumb in `ui/slider.tsx`), matching Radix Slider's in-bounds thumb offset. */
const SLIDER_THUMB_HALF_PX = 10;

/** CSS `left` value matching Radix Slider's thumb center for step `at` of `count`. */
function sliderStopLeft(at: number, count: number): string {
  const pct = count > 1 ? (at / (count - 1)) * 100 : 0;
  const offset = SLIDER_THUMB_HALF_PX * (1 - (2 * pct) / 100);
  if (Math.abs(offset) < 0.001) return `${pct}%`;
  return `calc(${pct}% ${offset > 0 ? "+" : "-"} ${Math.abs(offset).toFixed(3)}px)`;
}

/** The checkpoint a slider key steps to from `index`, mirroring Radix Slider's own keys; null for keys it ignores. */
export function sliderKeyTarget(key: string, shiftKey: boolean, index: number, last: number): number | null {
  if (last < 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return last;
  const back = key === "ArrowLeft" || key === "ArrowDown" || key === "PageDown";
  const forward = key === "ArrowRight" || key === "ArrowUp" || key === "PageUp";
  if (!back && !forward) return null;
  const multiplier = key === "PageUp" || key === "PageDown" || (shiftKey && key.startsWith("Arrow")) ? 10 : 1;
  return Math.min(last, Math.max(0, index + (back ? -multiplier : multiplier)));
}

/** The checkpoint a drag snaps to when it ends at `value`. */
export function snapSliderIndex(value: number, last: number): number {
  return Math.min(last, Math.max(0, Math.round(value)));
}

/**
 * The thinking levels as the steps of one slider, lowest on the left, with each step's name under it. Dragging moves
 * the thumb freely and snaps to the nearest level on release; the keys step level by level, as Radix Slider did.
 */
function ThinkingSlider({ row, glide, onGlideChange }: { row: ChoiceRow; glide: boolean; onGlideChange: (glide: boolean) => void }) {
  const index = Math.max(
    0,
    row.choices.findIndex((choice) => choice.value === row.value),
  );
  const count = row.choices.length;
  const last = count - 1;
  const disabled = count < 2;
  // Where the thumb is while a drag is in flight; null outside one, so the committed level shows. The refs hold the
  // same for the event handlers, which can run before the state has rendered: the drag value, and the pointer that
  // owns the drag, so a second pointer cannot end it and a key press can.
  const [drag, setDrag] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const pointerRef = useRef<number | null>(null);
  const shown = drag ?? index;

  /** Commit where a drag ended: snap to the nearest level and pick it. */
  const endDrag = () => {
    const value = dragRef.current;
    if (value === null) return;
    dragRef.current = null;
    setDrag(null);
    onGlideChange(true);
    const choice = row.choices[snapSliderIndex(value, last)];
    if (choice && choice.value !== row.value) row.onPick(choice.value);
  };

  /** Abandon a drag the pointer did not finish (a cancelled gesture or a lost capture): glide back, pick nothing. */
  const cancelDrag = () => {
    if (dragRef.current === null) return;
    dragRef.current = null;
    setDrag(null);
    onGlideChange(true);
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between">
        <SectionLabel>{row.label}</SectionLabel>
        <span className={cn("text-xs text-subtle-foreground", count > 0 && "pointer-coarse:hidden")}>{count === 0 ? "Not supported" : "←/→ or drag"}</span>
      </div>
      <Slider
        aria-label={row.label}
        min={0}
        max={Math.max(1, last)}
        // A fine step lets the thumb follow the pointer between checkpoints; the keys are handled below, so Radix never steps by it.
        step={0.001}
        value={[shown]}
        disabled={disabled}
        className={cn(
          "**:data-[slot=slider-track]:h-3 **:data-[slot=slider-thumb]:size-5",
          // Only discrete changes glide (keys, label picks, the snap on release); mounting and dragging never do.
          glide &&
            "*:has-[>[data-slot=slider-thumb]]:transition-[left] *:has-[>[data-slot=slider-thumb]]:duration-200 *:has-[>[data-slot=slider-thumb]]:ease-out *:has-[>[data-slot=slider-thumb]]:motion-reduce:transition-none **:data-[slot=slider-range]:transition-[left,right] **:data-[slot=slider-range]:duration-200 **:data-[slot=slider-range]:ease-out **:data-[slot=slider-range]:motion-reduce:transition-none",
        )}
        onPointerDown={(event) => {
          onGlideChange(false);
          if (pointerRef.current === null) pointerRef.current = event.pointerId;
        }}
        onPointerUp={(event) => {
          if (event.pointerId !== pointerRef.current) return;
          pointerRef.current = null;
          endDrag();
        }}
        onPointerCancel={(event) => {
          if (event.pointerId !== pointerRef.current) return;
          pointerRef.current = null;
          cancelDrag();
        }}
        onLostPointerCapture={(event) => {
          if (event.pointerId !== pointerRef.current) return;
          pointerRef.current = null;
          cancelDrag();
        }}
        onKeyDown={(event) => {
          const dragValue = dragRef.current;
          const base = dragValue !== null ? snapSliderIndex(dragValue, last) : index;
          const target = sliderKeyTarget(event.key, event.shiftKey, base, last);
          if (target === null) return;
          // Keep Radix's own key handling from stepping by the fine step as well.
          event.preventDefault();
          if (disabled) return;
          if (dragValue !== null) {
            // A key press ends a drag in flight, stepping once from the checkpoint the thumb snaps to; the held
            // pointer no longer owns the thumb.
            dragRef.current = null;
            setDrag(null);
            pointerRef.current = null;
          }
          if (target === base && dragValue === null) return;
          onGlideChange(true);
          const choice = row.choices[target];
          if (choice && choice.value !== row.value) row.onPick(choice.value);
        }}
        onValueChange={([next]) => {
          if (next === undefined || pointerRef.current === null) return;
          dragRef.current = next;
          setDrag(next);
        }}
      />
      <div className="relative h-4 text-xs leading-4 text-subtle-foreground">
        {row.choices.map((choice, at) => {
          const position = at === 0 ? { left: 0 } : at === last ? { right: 0 } : { left: sliderStopLeft(at, count) };
          return (
            <button
              key={choice.value}
              type="button"
              data-touch="off"
              disabled={disabled}
              onClick={() => {
                if (choice.value !== row.value) {
                  onGlideChange(true);
                  row.onPick(choice.value);
                }
              }}
              style={position}
              className={cn(
                "absolute top-0 cursor-pointer whitespace-nowrap transition-colors hover:text-foreground disabled:cursor-default",
                at > 0 && at < last && "-translate-x-1/2",
                at === Math.round(shown) && "font-medium text-foreground",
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

/** What an agent has left before a limit stops it, beside its name: picking a spent one would only wait. */
function AgentUsage({ harness, windows }: { harness: Harness; windows: UsageWindow[] }) {
  const left = useAppStore((state) => settingChoice(state.settings, "usage_display", ["used", "left"] as const, "used") === "left");
  const now = useNow();
  const room = agentRoom(windows, harness, now);
  if (room === null) return null;
  return (
    <span className={cn("ms-auto font-normal tabular-nums", room.used >= 90 ? "text-destructive" : room.used >= 70 ? "text-warning" : "text-subtle-foreground")}>
      {/* The heading stands over free models too, which this limit does not stop. */}
      {harness === "opencode" ? "Go: " : null}
      {roomLabel(room, left, (time) => wakeTimeLabel(time, now))}
    </span>
  );
}

function ModelRow({
  model,
  value,
  selected,
  favorite,
  showHarnessLogo = false,
  onSelect,
  onToggleFavorite,
}: {
  model: ModelChoice;
  value: string;
  selected: boolean;
  favorite: boolean;
  showHarnessLogo?: boolean;
  onSelect: () => void;
  onToggleFavorite: () => void;
}) {
  return (
    <CommandItem
      value={value}
      keywords={[model.name, model.id, model.harnessName]}
      onSelect={onSelect}
      className={cn("group/item data-[selected=true]:bg-foreground/6", PICKER_ROW, "gap-2 py-1 max-md:py-1", selected && "bg-foreground/4")}
    >
      {showHarnessLogo ? (
        <HarnessLogo harness={model.harness} className={MARK_CLASS} />
      ) : null}
      <span className={cn("min-w-0 flex-1 truncate", selected && "font-medium")}>{model.name}</span>
      {selected ? <PickerCheck /> : null}
      <button
        type="button"
        data-touch="off"
        aria-label={favorite ? `Remove ${model.name} from favorites` : `Add ${model.name} to favorites`}
        aria-pressed={favorite}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggleFavorite();
        }}
        className={cn(
          "-mr-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm transition-opacity hover:bg-foreground/8 focus-visible:opacity-100 focus-visible:outline-none",
          favorite
            ? "opacity-100"
            : "opacity-25 group-hover/item:opacity-60 group-data-[selected=true]/item:opacity-60 hover:!opacity-100 max-md:opacity-50",
        )}
      >
        <Star
          aria-hidden="true"
          className={cn(
            "size-3.5",
            favorite ? "fill-warning text-warning" : "text-muted-foreground",
          )}
        />
      </button>
    </CommandItem>
  );
}

/** The rows inside the popover, mounted only while the popover content is present. */
function ModelPickerList({
  picker,
  openedAt,
  sliderGlide,
  setSliderGlide,
  favorites,
  onToggleFavorite: onToggleFavoriteProp,
}: {
  picker: PickerModel;
  openedAt: number;
  sliderGlide: boolean;
  setSliderGlide: (glide: boolean) => void;
  favorites: readonly string[];
  onToggleFavorite?: (key: string) => void;
}) {
  const toggleFavorite =
    onToggleFavoriteProp ??
    ((key: string) => {
      writeSetting(FAVORITE_MODELS_PATH, toggledFavoriteModel(favorites, key));
    });
  const modelByKey = useMemo(
    () => new Map(picker.models.map((model) => [encodeModel(model.harness, model.id), model])),
    [picker.models],
  );
  const favoriteSet = new Set(favorites);
  const favoriteModels = favorites
    .map((key) => modelByKey.get(key))
    .filter((model): model is ModelChoice => model !== undefined);
  const topOptions = [picker.defaultOption ?? []].flat() as DefaultOption[];
  const topOptionValue = (index: number) => (index === 0 ? DEFAULT_VALUE : `${DEFAULT_VALUE}_${index}`);
  const selectedTopIndex = topOptions.findIndex((option) => option.selected);
  const selectedKey =
    selectedTopIndex >= 0
      ? topOptionValue(selectedTopIndex)
      : `${picker.selected.harness}:${picker.selected.model}`;
  const defaultCommandValue =
    selectedTopIndex < 0 && favoriteSet.has(selectedKey) && modelByKey.has(selectedKey)
      ? `fav:${selectedKey}`
      : selectedKey;
  const shownUsage = picker.shownUsage ?? picker.usage;
  // A spent agent reads dim: picking it only waits for its reset.
  const spent = (group: ModelChoice[]) =>
    picker.usage !== undefined && group.every((model) => (agentRoom(picker.usage ?? [], model.harness, openedAt, model.id)?.used ?? 0) >= 100);
  // Each model's precomputed search text, keyed by its command value, so the filter is a lookup per keystroke.
  const searchHaystacks = useMemo(() => {
    const haystacks = new Map<string, string>();
    for (const model of picker.models) {
      const key = encodeModel(model.harness, model.id);
      const haystack = modelSearchText(model);
      haystacks.set(key, haystack);
      haystacks.set(`fav:${key}`, haystack);
    }
    return haystacks;
  }, [picker.models]);

  // Picking a model can move the effort slider under it; the thumb jumps there rather than gliding.
  const pickModel = (model: ModelChoice) => {
    setSliderGlide(false);
    picker.onPickModel(model);
  };

  return (
    <>
      <Command
        // The list is filtered on the model's name, id and harness, so "codex gpt" finds GPT under Codex.
        filter={(value, search, keywords = []) => {
          const words = search.toLowerCase().split(/\s+/).filter(Boolean);
          // Models carry a precomputed haystack; anything else (the default options) falls back to its keywords.
          const hay = searchHaystacks.get(value) ?? [value, ...keywords].join(" ").toLowerCase();
          return words.every((word) => hay.includes(word)) ? 1 : 0;
        }}
        defaultValue={defaultCommandValue}
        className="min-h-0 flex-1"
        // Up and down move through the models; left and right step the thinking level, as the old picker did.
        onKeyDown={(event) => {
          const thinking = picker.thinking;
          if (thinking === null || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          // With text in the search box they move through it.
          if (event.target instanceof HTMLInputElement && event.target.value !== "") return;
          event.preventDefault();
          const next = stepChoice(thinking, event.key === "ArrowLeft" ? -1 : 1);
          if (next !== null) {
            setSliderGlide(true);
            thinking.onPick(next);
          }
        }}
      >
        <PickerSearch placeholder="Search models" />
        <CommandList className="max-h-[344px] min-h-0 flex-1">
          <CommandEmpty className="py-4 text-center text-2sm text-subtle-foreground">No models match.</CommandEmpty>
          {topOptions.length > 0 ? (
            <PickerGroup>
              {topOptions.map((option, index) => {
                const value = topOptionValue(index);
                return (
                  <CommandItem
                    key={value}
                    value={value}
                    keywords={option.model ? [option.label, option.model.name] : [option.label]}
                    onSelect={() => {
                      setSliderGlide(false);
                      option.onPick();
                    }}
                    className={cn(PICKER_ROW, "gap-2 data-[selected=true]:bg-foreground/6", option.selected && "bg-foreground/4")}
                  >
                    {option.model ? (
                      <HarnessLogo harness={option.model.harness} className={MARK_CLASS} />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {option.model ? (
                      <span className="shrink-0 text-xs text-subtle-foreground">{option.model.name}</span>
                    ) : null}
                    {option.selected ? <PickerCheck /> : null}
                  </CommandItem>
                );
              })}
            </PickerGroup>
          ) : null}
          {favoriteModels.length > 0 ? (
            <>
              <PickerGroup heading="Favorites">
                {favoriteModels.map((model) => {
                  const key = encodeModel(model.harness, model.id);
                  return (
                    <ModelRow
                      key={`fav:${key}`}
                      model={model}
                      value={`fav:${key}`}
                      selected={key === selectedKey}
                      favorite
                      showHarnessLogo
                      onSelect={() => pickModel(model)}
                      onToggleFavorite={() => toggleFavorite(key)}
                    />
                  );
                })}
              </PickerGroup>
            </>
          ) : null}
          {byHarness(picker.models).map((group) => (
            <PickerGroup key={group[0].harness} className={cn(spent(group) && "[&_[cmdk-group-items]]:opacity-55")} heading={
              <span className="flex w-full items-center gap-1.5">
                <HarnessLogo harness={group[0].harness} className="size-3.5 shrink-0" />
                {group[0].harnessName}
                {group[0].checking === true ? (
                  <span className="text-2xs font-normal text-subtle-foreground">checking…</span>
                ) : null}
                {(group[0].modelsError ?? null) !== null ? (
                  <span className="text-2xs font-normal text-warning" title={group[0].modelsError ?? undefined}>
                    last known
                  </span>
                ) : null}
                {group[0].signedOut === true ? (
                  <span className="ms-auto text-2xs font-normal text-warning">Signed out</span>
                ) : shownUsage ? (
                  <AgentUsage harness={group[0].harness} windows={shownUsage} />
                ) : null}
              </span>
            }>
              {group.map((model) => {
                const key = encodeModel(model.harness, model.id);
                return (
                  <ModelRow
                    key={key}
                    model={model}
                    value={key}
                    selected={key === selectedKey}
                    favorite={favoriteSet.has(key)}
                    onSelect={() => pickModel(model)}
                    onToggleFavorite={() => toggleFavorite(key)}
                  />
                );
              })}
            </PickerGroup>
          ))}
        </CommandList>
      </Command>

      {picker.thinking ? (
        // A rule ends the scrolling list above, so its last heading never runs into the slider.
        <PickerFooter className="p-4 pt-3">
          <ThinkingSlider
            row={{ ...picker.thinking, label: picker.selected.model === null ? picker.thinking.label : `${picker.thinking.label} for ${picker.modelName}` }}
            glide={sliderGlide}
            onGlideChange={setSliderGlide}
          />
        </PickerFooter>
      ) : null}
    </>
  );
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
  favorites: favoritesProp,
  onToggleFavorite: onToggleFavoriteProp,
  open: openProp,
  onOpenChange,
}: {
  picker: PickerModel;
  disabled?: boolean;
  side?: "top" | "bottom";
  align?: "start" | "end";
  /** Pass true when rendered inside a modal Dialog so wheel scrolling inside the list isn't blocked by the dialog. */
  modal?: boolean;
  /** `composer` renders a borderless ghost button that shows only its mark in a tight message box; `field` keeps the outline. */
  appearance?: "field" | "composer";
  ariaLabel?: string;
  className?: string;
  /** Overrides the persisted `client.favoriteModels` list (mainly for tests). */
  favorites?: readonly string[];
  onToggleFavorite?: (key: string) => void;
  /** Controlled open state; omit to let the picker keep its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = openProp ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  // Whether the effort slider glides between checkpoints. False on open and while dragging, so the thumb never
  // animates into place; discrete changes (keys, label picks, the snap on release) turn it on.
  const [sliderGlide, setSliderGlide] = useState(false);
  const isComposer = appearance === "composer";
  const isDisabled = disabled || modelPickerDisabled(picker);
  const isOpen = !isDisabled && open;
  // The clock only ticks while the picker is open; a closed picker must not re-render every minute for a
  // reset time nobody can see. Opening it refreshes the time on the next frame.
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  useEffect(() => {
    if (!isOpen) return;
    const frame = requestAnimationFrame(() => setOpenedAt(Date.now()));
    const timer = setInterval(() => setOpenedAt(Date.now()), 60_000);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, [isOpen]);
  const settings = useAppStore((state) => state.settings);
  const favorites = favoritesProp ?? favoriteModelsSetting(settings);
  // Reset the glide whenever the picker opens or closes or the slider appears or leaves, so a remount never glides
  // on its own; adjusted during render, as the repo's lint rules require.
  const glideScope = `${isOpen}:${picker.thinking !== null}`;
  const [lastGlideScope, setLastGlideScope] = useState(glideScope);
  if (lastGlideScope !== glideScope) {
    setLastGlideScope(glideScope);
    setSliderGlide(false);
  }

  return (
    <Popover open={isOpen} onOpenChange={setOpen} modal={modal}>
      <PopoverTrigger asChild disabled={isDisabled}>
        <ComposerChip
          tone={isComposer ? "ghost" : "card"}
          aria-label={
            ariaLabel ?? `Model: ${picker.modelName}${picker.effortName ? `, ${picker.effortName} thinking` : ""}`
          }
          className={cn(isComposer && "tight:px-0", className)}
        >
          {picker.selected.harness ? (
            <HarnessLogo
              harness={picker.selected.harness}
              className={cn(MARK_CLASS, isComposer && "tight:size-5")}
            />
          ) : isComposer ? (
            <Bot className={cn(MARK_CLASS, "tight:size-5")} aria-hidden="true" />
          ) : null}
          <span className={cn("max-w-44 truncate", isComposer && "tight:hidden")}>{picker.modelName}</span>
          {picker.effortName ? (
            <span className={cn("shrink-0 rounded-sm bg-muted px-1 text-xs text-muted-foreground", isComposer && "tight:hidden")}>{picker.effortName}</span>
          ) : null}
          <ChevronDown
            className={cn("ms-auto shrink-0", isComposer ? "size-3.5 text-subtle-foreground tight:hidden" : "size-4 text-muted-foreground opacity-50")}
            aria-hidden="true"
          />
        </ComposerChip>
      </PopoverTrigger>
      <PickerContent align={align} side={side} className="w-[340px]">
        <ModelPickerList
          picker={picker}
          openedAt={openedAt}
          sliderGlide={sliderGlide}
          setSliderGlide={setSliderGlide}
          favorites={favorites}
          onToggleFavorite={onToggleFavoriteProp}
        />
      </PickerContent>
    </Popover>
  );
}
