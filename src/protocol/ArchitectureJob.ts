// The protocol types: edited by hand, shared by the host and the client.

/**
 * A mapping in progress, or how the last one ended.
 */
export type ArchitectureJob = { "state": "running", component: string | null, } | { "state": "finished", component: string | null, } | { "state": "failed", component: string | null, message: string, };
