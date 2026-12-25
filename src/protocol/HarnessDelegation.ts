// The protocol types: edited by hand, shared by the host and the client.

/**
 * The one "Allow cross-harness subagents" switch: receiving delegated work and delegating out are the same choice.
 */
export type HarnessDelegation = { 
/**
 * Can be delegated to (`access.on`).
 */
on: boolean, 
/**
 * Can be delegated to by another harness, and may call one itself (`access.cross_harness`).
 */
crossHarness: boolean, 
/**
 * Why the adapter cannot be a subagent at all; the switch is then shown disabled with this as its description.
 */
refusal: string | null, };
