/**
 * Settings → Harnesses: what the page shows of one harness, and what it may write. Every rule of the page lives here, so
 * a client only draws it.
 */
import { statSync } from "node:fs";

import { Effect } from "effect";

import type { AdapterFeature } from "@/protocol/AdapterFeature";
import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";
import type { HarnessSetup } from "@/protocol/HarnessSetup";

import { type Failure, failure } from "../base/errors.ts";
import { findExecutable } from "../platform/find.ts";
import * as d from "../store/decode.ts";
import {
  type Agent,
  AGENTS,
  type AgentModel,
  decodeSettings,
  enabledHarnessesList,
  harnessEnabled,
  harnessModels,
  pickedModels,
  setHarnessModels,
  type Settings,
  subagentAccess,
} from "../store/settings.ts";
import { HARNESSES } from "../store/wire.ts";
import type { Adapter } from "./adapter.ts";
import { type Group, GROUPS, refusal } from "./capabilities.ts";
import { scanCostly } from "./claude/costly.ts";
import { parseSkillLimits, skillLimitsText } from "./claude/trim.ts";

type AdapterOf = (harness: Harness) => Adapter;

/** The models a harness offers: only those its adapter reported, and none while it cannot run. A failed refresh keeps
 * the last known list. */
const catalog = (settings: Settings, harness: Harness, problem: string | null): readonly AgentModel[] =>
  problem === null ? harnessModels(settings, harness) : [];

/** The adapter checklist: one row per capability group, derived from the adapter's capability table. */
export const featuresOf = (adapter: Adapter): AdapterFeature[] =>
  (Object.keys(GROUPS) as Group[]).map((group) => {
    const reason = refusal(adapter.capabilities[group]);
    return {
      label: GROUPS[group],
      available: reason === null,
      status: reason === null ? "Supported" : "Unavailable",
      reason,
      // No adapter offers a capability its maker's terms leave in doubt.
      termsUrl: null,
    };
  });

/** Everything the page shows for `harness`. `found` is the Claude Code executable discovery came to. */
export function configOf(
  settings: Settings,
  adapter: Adapter,
  problem: string | null,
  found: string | null,
  setup: HarnessSetup,
  lookup: { readonly checking?: boolean; readonly modelsError?: string | null } = {},
): HarnessConfig {
  const { harness } = adapter;
  const access = subagentAccess(settings, harness);
  const picked = pickedModels(settings, harness);
  return {
    harness,
    enabled: harnessEnabled(settings, harness),
    problem,
    checking: lookup.checking === true,
    modelsError: lookup.modelsError ?? null,
    models: catalog(settings, harness, problem).map(({ efforts, id, name }) =>
      efforts === null ? { id, name } : { efforts, id, name },
    ),
    // No stored list means every model is on, which the page shows as nothing ticked in particular.
    picked: picked.length === 0 ? null : picked,
    delegation: { on: access.on, crossHarness: access.cross_harness, refusal: refusal(adapter.capabilities.subagents) },
    claude:
      harness === "claude"
        ? {
            chrome: settings.chrome_default,
            hiddenSkills: skillLimitsText(settings.limits),
            executable: settings.claude_path,
            found,
            costly: scanCostly().map(({ name, source, effect }) => ({ name, source, effect })),
          }
        : null,
    features: featuresOf(adapter),
    setup,
  };
}

/** The picker's rows: what the adapter offers, then any ticked model it no longer offers so it can be unticked. A
 * failed refresh still shows the last known rows. */
export function modelRows(settings: Settings, harness: Harness, problem: string | null): HarnessModelRow[] {
  const offered = catalog(settings, harness, problem);
  if (offered.length === 0) return [];
  const picked = pickedModels(settings, harness);
  // A harness nobody configured has every model ticked, which is stored as no list at all.
  const ticked = (id: string) => picked.length === 0 || picked.includes(id);
  return [
    ...offered.map(({ id, name }) => ({ id, name, picked: ticked(id), offered: true })),
    ...picked
      .filter((id) => !offered.some((model) => model.id === id))
      .map((id) => ({ id, name: id, picked: true, offered: false })),
  ];
}

/** The tick list as the page stores it. The page can never untick the last one, so an empty list means all of them. */
export function storePicked(settings: Settings, harness: Harness, picked: string[]): void {
  if (harness === "claude") settings.claude_picked = picked;
  else settings.custom_subagents[`${harness}_models`] = picked;
}

/** Switches `harness` on, keeping the list in its registered order. False when it already was. */
export function enableHarness(settings: Settings, harness: Harness): boolean {
  const enabled = enabledHarnessesList(settings);
  if (enabled.includes(harness)) return false;
  settings.enabled_harnesses = HARNESSES.filter((known) => known === harness || enabled.includes(known));
  return true;
}

/** Runs a decoder of the settings' own on what the page sent; `label` says which write was wrong. */
const decoded = <T>(label: string, read: () => T): Effect.Effect<T, Failure> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(read());
    } catch (error) {
      if (error instanceof d.Invalid) return Effect.fail(failure(`${label}: ${error.message}`));
      throw error;
    }
  });

/** `value` read the way the setting `key` is read. */
const asSetting = <K extends keyof Settings>(label: string, key: K, value: unknown) =>
  decoded(label, () => decodeSettings({ [key]: value })[key]);

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The `claude` CLI Settings pins: an existing file, or where a program on the PATH is. A bare name is resolved before it
 * is stored, because discovery only honours a path that is a file. */
const executable = (text: string): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    const path = text.trim();
    if (isFile(path)) return Effect.succeed(path);
    return Effect.flatMap(findExecutable(path), (found) =>
      found === null ? Effect.fail(failure(`Claude path: “${text}” is not a file or a program on PATH.`)) : Effect.succeed(found),
    );
  });

/**
 * Applies one write of the page to `settings`, refusing what the page refuses. `harness` is the harness whose page made
 * it: a path that belongs to another harness is a mistake, not a write.
 */
export const applyWrite = (
  settings: Settings,
  adapterOf: AdapterOf,
  harness: Harness,
  path: string,
  value: unknown,
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const nameOf = (of: Harness) => adapterOf(of).name;
    const onlyClaude =
      harness === "claude" ? Effect.void : Effect.fail(failure(`${nameOf(harness)} has no Claude Code settings.`));
    const notItsPage = (of: Harness) => failure(`${nameOf(of)}'s subagent settings belong to its own page, not this one.`);
    switch (path) {
      case "enabled_harnesses": {
        const asked = yield* decoded(path, () => d.array((item) => d.variant<Harness>(HARNESSES)(item))(value));
        const enabled = HARNESSES.filter((known) => asked.includes(known));
        if (enabled.length === 0) {
          return yield* Effect.fail(failure("At least one harness stays on: m4code needs somewhere to start a session."));
        }
        settings.enabled_harnesses = enabled;
        return;
      }
      case "claude_path": {
        yield* onlyClaude;
        const text = yield* decoded(path, () => d.nullable(d.string)(value));
        settings.claude_path = text === null || text.trim() === "" ? null : yield* executable(text);
        return;
      }
      case "chrome_default":
        yield* onlyClaude;
        settings.chrome_default = yield* decoded(path, () => d.boolean(value));
        return;
      case "limits":
        yield* onlyClaude;
        if (typeof value !== "string") return yield* Effect.fail(failure("limits: the hidden-skills field takes text."));
        settings.limits = yield* parseSkillLimits(value);
        return;
      case "claude_models":
        yield* onlyClaude;
        setHarnessModels(settings, "claude", yield* asSetting(path, "claude_models", value));
        return;
      case "claude_picked":
        yield* onlyClaude;
        settings.claude_picked = yield* asSetting(path, "claude_picked", value);
        return;
      case "custom_subagents":
        // The whole object writes every agent at once, so only a page that owns none of them may replace it.
        if (harness !== "claude") return yield* Effect.fail(notItsPage(harness));
        settings.custom_subagents = yield* asSetting(path, "custom_subagents", value);
        return;
      case "claude_subagents":
        yield* onlyClaude;
        settings.claude_subagents = yield* asSetting(path, "claude_subagents", value);
        return;
      case "claude_subagents.on":
      case "claude_subagents.cross_harness": {
        yield* onlyClaude;
        const on = yield* decoded(path, () => d.boolean(value));
        settings.claude_subagents = { on, edits: settings.claude_subagents.edits, cross_harness: on };
        return;
      }
      case "claude_subagents.edits": {
        yield* onlyClaude;
        const edits = yield* decoded(path, () => d.boolean(value));
        settings.claude_subagents = { ...settings.claude_subagents, edits };
        return;
      }
      case "usage_group": {
        const chosen = yield* decoded(path, () => d.nullable(d.string)(value));
        const groups = { ...settings.usage_groups };
        if (chosen === null || chosen === "") delete groups[harness];
        else groups[harness] = chosen;
        settings.usage_groups = groups;
        return;
      }
    }
    if (!path.startsWith("custom_subagents.")) {
      return yield* Effect.fail(failure(`${path} is not a setting this page writes.`));
    }
    const rest = path.slice("custom_subagents.".length);
    const agent: Agent | undefined = AGENTS.find((known) => rest === known) ?? AGENTS.find((known) => rest.startsWith(known));
    if (agent === undefined) return yield* Effect.fail(failure(`${rest} is not one of m4code's subagents.`));
    if (harness !== agent) return yield* Effect.fail(notItsPage(agent));
    const field = rest.slice(agent.length);
    const custom = settings.custom_subagents;
    switch (field) {
      case "":
      case "_cross_harness": {
        // The single delegation switch writes both, so the two can never disagree.
        const on = yield* decoded(`subagents${field}`, () => d.boolean(value));
        custom[agent] = on;
        custom[`${agent}_cross_harness`] = on;
        return;
      }
      case "_edits":
        custom[`${agent}_edits`] = yield* decoded("subagents_edits", () => d.boolean(value));
        return;
      case "_models":
        custom[`${agent}_models`] = yield* decoded("subagents_models", () => d.array(d.string)(value));
        return;
      case "_catalog":
        setHarnessModels(settings, agent, yield* asSetting("subagents_catalog", "claude_models", value));
        return;
      default:
        return yield* Effect.fail(failure(`subagents${field} is not a setting this page writes.`));
    }
  });
