import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";
import { call } from "@/runtime/api";

/**
 * Settings → Harnesses. The host owns the settings this page shows and the rules it enforces (`workers/harnesses.rs`):
 * the last enabled harness stays on, the last ticked model stays ticked, and a path only writes its own harness.
 */

/** Everything the page shows for one harness: its models, its switches and what the adapter declares. */
export function readHarness(harness: Harness): Promise<HarnessConfig> {
  return call<HarnessConfig>("harness.config", { harness });
}

/** Ask every enabled harness for its models again; the answers arrive as a `harnesses` event. */
export function refreshHarnesses(): Promise<unknown> {
  return call<unknown>("harness.doctor");
}

/** One write of the page, as a settings path and the value it takes. */
export function writeHarness(harness: Harness, path: string, value: unknown): Promise<null> {
  return call<null>("harness.set", { harness, path, value });
}

/** The models picker's rows: what the adapter offers, then any ticked id it no longer offers. */
export function readHarnessModels(harness: Harness): Promise<HarnessModelRow[]> {
  return call<HarnessModelRow[]>("harness.models", { harness });
}

/** The ticked models. No list means every model is on, which is how an untouched harness is stored. */
export function writeHarnessModels(harness: Harness, picked: string[]): Promise<null> {
  return call<null>("harness.setModels", { harness, picked });
}
