// The protocol types: edited by hand, shared by the host and the client.

/**
 * One setting that makes Claude Code cost more, and where it was found.
 */
export type CostlySetting = { name: string, 
/**
 * "m4code's environment" or "Claude Code's settings.json".
 */
source: string, effect: string, };
