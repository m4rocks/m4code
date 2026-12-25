import type { Harness } from "@/protocol/Harness";

import { type Settings, subagentAccess } from "../store/settings.ts";
import type { Adapter } from "./adapter.ts";

/**
 * What an adapter lets m4code do with its agent. Every capability is decided by two facts: whether the harness can
 * technically do it, with the test that verifies it or the sentence that says why not, and the terms of service that
 * allow m4code to use it. A refused capability always has a sentence the UI can show.
 */

/** The capability groups every adapter answers for: the stable id on the wire, and the label in Settings → Harnesses. */
export const GROUPS = {
  models: "Models",
  modes: "Permission modes",
  effort: "Thinking effort",
  mcp: "MCP servers",
  images: "Image attachments",
  steering: "Mid-turn steering",
  compaction: "Compaction",
  usage: "Usage limits",
  windowing: "Context window meter",
  rewind: "Rewind messages",
  fork: "Fork conversations",
  subagents: "Subagents",
  textGeneration: "Background text generation",
  plans: "Plan updates",
} as const;

export type Group = keyof typeof GROUPS;

/** Where the maker's terms of service allow m4code to use its agent. */
export interface Terms {
  readonly url: string;
  readonly sentence: string;
}

export interface Fact {
  readonly terms: Terms;
  /** The test that verifies it, or why the harness cannot do it: a whole sentence, shown to the user as is. */
  readonly support: { readonly test: string } | { readonly refusal: string };
}

export type Capabilities = Readonly<Record<Group, Fact>>;

export const supported = (terms: Terms, test: string): Fact => ({ terms, support: { test } });
export const unsupported = (refusal: string, terms: Terms): Fact => ({ terms, support: { refusal } });

/** Why this is refused, or null when it is allowed. */
export const refusal = (fact: Fact): string | null => ("refusal" in fact.support ? fact.support.refusal : null);
export const allows = (capabilities: Capabilities, group: Group): boolean => refusal(capabilities[group]) === null;

const UNSTATED = "This harness has not been checked for this capability yet.";

/**
 * What every adapter gets from m4code's own session code, with the tests of that code. The rest differs from one agent to
 * the next, so an adapter's table has to say it.
 */
export const sharedCapabilities = (terms: Terms): Capabilities => ({
  models: unsupported(UNSTATED, terms),
  modes: supported(terms, "permission::each_harness_runs_the_three_permissions_in_these_modes"),
  effort: supported(terms, "session::effort_options"),
  mcp: unsupported(UNSTATED, terms),
  images: supported(terms, "session::image_attachments"),
  steering: supported(terms, "session::decide_steer"),
  compaction: supported(terms, "session::compact"),
  usage: unsupported(UNSTATED, terms),
  windowing: supported(terms, "session::context_usage"),
  rewind: supported(terms, "rpc::rewind"),
  fork: supported(terms, "rpc::fork"),
  subagents: supported(terms, "capabilities::a_cross_harness_subagent_needs_the_toggle_on_both_sides"),
  textGeneration: unsupported(UNSTATED, terms),
  plans: supported(terms, "thread::plan_updates"),
});

/** Why a conversation may not move from one harness to the other, the source's reason before the target's. */
export function handoffRefusal(from: Adapter, to: Adapter): string | null {
  if (from.harness === to.harness) return null;
  return refusal(from.capabilities.fork) ?? refusal(to.capabilities.fork);
}

/**
 * Why a session on `parent` may not start a subagent on `child`: both adapters have to allow it, and a subagent on
 * another harness needs "Allow cross-harness subagents" on for both. A parent that isn't an agent session (null) asks
 * only the child's adapter.
 */
export function subagentRefusal(settings: Settings, parent: Adapter | null, child: Adapter): string | null {
  const adapters = (parent === null ? null : refusal(parent.capabilities.subagents)) ?? refusal(child.capabilities.subagents);
  if (adapters !== null || parent === null) return adapters;
  return crossingRefusal(settings, parent.harness, child.harness);
}

/**
 * Why a session on `from` may not reach `to`, another harness, through m4code's tools: a subagent, or a session it
 * starts. Both need "Allow cross-harness subagents" on.
 */
export function crossingRefusal(settings: Settings, from: Harness, to: Harness): string | null {
  if (from === to) return null;
  if (!subagentAccess(settings, from).cross_harness) {
    return "Cross-harness subagents are off for this session's harness in Settings → Harnesses.";
  }
  if (!subagentAccess(settings, to).cross_harness) {
    return "Cross-harness subagents are off for this harness in Settings → Harnesses.";
  }
  return null;
}
