// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";

/**
 * What happens when a usage window runs out mid-turn (D48).
 */
export type LimitPolicy = { "kind": "pause" } | { "kind": "autoResume" } | { "kind": "handoff", harness: Harness, model: string | null, };
