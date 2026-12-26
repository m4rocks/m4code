import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";

/**
 * The Harnesses page's readings, kept out of the components so its rules can be read on their own. The host enforces the same ones (`host/harness/page.ts`).
 */

/** The settings path the one delegation switch writes: receiving delegated work and delegating out are one choice. */
export function delegationPath(harness: Harness): string {
  return harness === "claude" ? "claude_subagents.cross_harness" : `custom_subagents.${harness}_cross_harness`;
}

/**
 * The delegation switch as the page draws it: a harness whose adapter cannot be a subagent is switched off and
 * disabled, with the adapter's own refusal as its description.
 */
export function delegationView(config: HarnessConfig): { on: boolean; disabled: boolean; detail: string } {
  const refusal = config.delegation.refusal;
  return {
    on: config.delegation.crossHarness && refusal === null,
    disabled: refusal !== null,
    detail: refusal ?? "Let other harnesses call this one, and let this harness call others",
  };
}

/** "Couldn't load models (…)", "12 models · checking…", or "12 models · can start other agents". */
export function statusLine(config: HarnessConfig): { text: string; warning: boolean } {
  // The adapter could not be initialized, so its models are unavailable.
  if (config.problem !== null) return { text: `Couldn't load models (${config.problem})`, warning: true };
  const checking = config.checking === true;
  const modelsError = config.modelsError ?? null;
  if (config.models.length === 0) {
    if (modelsError !== null) return { text: `Couldn't load models (${modelsError})`, warning: true };
    if (checking) return { text: "Checking models…", warning: false };
  }
  // The ones ticked, or every offered model when the harness was never configured.
  const count = config.models.length === 0 ? 0 : (config.picked ?? config.models).length;
  const models = count === 0 ? "No models" : count === 1 ? "1 model" : `${count} models`;
  const state =
    modelsError !== null ? ` · couldn't refresh (${modelsError})` : checking ? " · checking models…" : "";
  return {
    text: `${models} · ${config.delegation.on ? "can start other agents" : "works alone"}${state}`,
    warning: modelsError !== null,
  };
}

/** The names of the ticked models, in the order they were ticked; the id itself for one no longer offered. */
export function pickedNames(config: HarnessConfig): string[] {
  if (config.problem !== null || config.models.length === 0 || config.picked === null) return [];
  return config.picked.map((id) => config.models.find((model) => model.id === id)?.name ?? id);
}

/** The models row's description, which says whether the tick list also reaches subagents. */
export function modelsDetail(config: HarnessConfig): string {
  return config.delegation.on ? "Shown in the model picker and offered to subagents" : "Shown in the model picker";
}

/** The models row's value: "2 of 107 on", "Checking models…", or why there is nothing to count. */
export function modelsValue(config: HarnessConfig): string {
  if (config.problem !== null) return "Couldn't load";
  if (config.models.length === 0) return config.checking === true ? "Checking models…" : "None loaded";
  // A dropped id is not counted.
  return `${config.models.filter((model) => isTicked(config.picked ?? [], model.id)).length} of ${config.models.length} on`;
}

/** Whether `id` is ticked. No list at all means every model is on. */
export function isTicked(picked: readonly string[], id: string): boolean {
  return picked.length === 0 || picked.includes(id);
}

/**
 * Tick or untick `id`. A harness nobody configured starts with every model ticked, so the first toggle fills the list
 * with all of them; the last ticked model stays ticked, so the model picker always has one and an empty list only ever
 * means "all of them".
 */
export function tick(picked: readonly string[], catalog: readonly string[], id: string): string[] {
  const list = picked.length === 0 ? [...catalog] : [...picked];
  const at = list.indexOf(id);
  if (at === -1) {
    list.push(id);
    return list;
  }
  if (list.length === 1) return list;
  list.splice(at, 1);
  return list;
}

/** The picker's rows after its search box: those with every word typed in their name or id, ignoring case. */
export function pickerRows(rows: readonly HarnessModelRow[], query: string): HarnessModelRow[] {
  const words = query.toLowerCase().split(/\s+/);
  return rows.filter((row) => words.every((word) => `${row.name} ${row.id}`.toLowerCase().includes(word)));
}

/** The models a first toggle starts from: every model the adapter still offers, never a dropped one. */
export function catalogIds(rows: readonly HarnessModelRow[]): string[] {
  return rows.filter((row) => row.offered).map((row) => row.id);
}

/** The harnesses to write to `enabled_harnesses` when one is switched on or off. */
export function toggledHarnesses(enabled: readonly Harness[], harness: Harness): Harness[] {
  return enabled.includes(harness) ? enabled.filter((current) => current !== harness) : [...enabled, harness];
}
