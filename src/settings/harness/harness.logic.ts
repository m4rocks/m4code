import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";

/**
 * The Harnesses page's readings, kept out of the components so the rules the old page had can be tested on their own
 * (`harness.logic.test.ts`). The host enforces the same ones (`src-tauri/src/host/workers/harnesses.rs`).
 */

/** What "Allow cross-harness subagents" means when the adapter allows it. */
export const DELEGATION_DETAIL = "Let other harnesses call this one, and let this harness call others";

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
    detail: refusal ?? DELEGATION_DETAIL,
  };
}

/** The three tones a row's second line uses: quiet, normal, and the warning the old page coloured `warning`. */
export type RowTone = "subtle" | "muted" | "warning";

/** "Disabled", "Enabled · couldn't load models (…)", or "Enabled · 12 models · cross-harness subagents on". */
export function statusLine(config: HarnessConfig): { text: string; tone: RowTone } {
  if (!config.enabled) return { text: "Disabled", tone: "subtle" };
  // The adapter could not be initialized, so its models are unavailable.
  if (config.problem !== null) {
    return { text: `Enabled · couldn't load models (${config.problem})`, tone: "warning" };
  }
  const count = pickedCount(config);
  const models = count === 0 ? "" : count === 1 ? " · 1 model" : ` · ${count} models`;
  const delegation = config.delegation.on ? "cross-harness subagents on" : "cross-harness subagents off";
  return { text: `Enabled${models} · ${delegation}`, tone: "muted" };
}

/** How many models are on: the ones ticked, or every offered model when the harness was never configured. */
export function pickedCount(config: HarnessConfig): number {
  if (config.problem !== null || config.models.length === 0) return 0;
  return config.picked === null ? config.models.length : config.picked.length;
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

/** The models row's value: "2 of 107 on", or why there is nothing to count. */
export function modelsValue(config: HarnessConfig): string {
  if (config.problem !== null) return "Couldn't load";
  if (config.models.length > 0) return onCount(config.models, config.picked);
  return "None loaded";
}

/** "2 of 107 on": how many of the models the adapter offers are ticked. A dropped id is not one of them. */
export function onCount(models: readonly { id: string }[], picked: string[] | null): string {
  const ticked = picked ?? [];
  return `${models.filter((model) => isTicked(ticked, model.id)).length} of ${models.length} on`;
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

/** Whether a model answers the picker's search: every word typed, in its name or its id, ignoring case. */
export function modelMatches(query: string, model: { id: string; name: string }): boolean {
  const haystack = `${model.name} ${model.id}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
    .every((word) => haystack.includes(word));
}

/** The picker's rows after its search box: the offered models, then the ones the adapter dropped. */
export function pickerRows(rows: readonly HarnessModelRow[], query: string): HarnessModelRow[] {
  return rows.filter((row) => modelMatches(query, row));
}

/** The models a first toggle starts from: every model the adapter still offers, never a dropped one. */
export function catalogIds(rows: readonly HarnessModelRow[]): string[] {
  return rows.filter((row) => row.offered).map((row) => row.id);
}

/** The harnesses to write to `enabled_harnesses` when one is switched on or off. */
export function toggledHarnesses(enabled: readonly Harness[], harness: Harness): Harness[] {
  return enabled.includes(harness) ? enabled.filter((current) => current !== harness) : [...enabled, harness];
}
