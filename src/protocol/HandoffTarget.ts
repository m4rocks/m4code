// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";

/**
 * Target harness (and optional model/effort) for a cross-harness handoff staged in the composer until send.
 */
export type HandoffTarget = { harness: Harness, model: string | null, effort: string | null, };
