// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";
import type { Pace } from "./Pace";

/**
 * One usage window of one harness, such as Claude's five-hour or weekly limit.
 */
export type UsageWindow = { harness: Harness, id: string, label: string, usedPct: number | null, resetsAt: number | null, windowDurationMins: number | null, checkedAt: number, pace: Pace, };
