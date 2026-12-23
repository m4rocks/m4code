// The protocol types: edited by hand, shared by the host and the client.

/**
 * Token and prompt-cache counts reported for one completed turn.
 */
export type TurnUsage = { 
/**
 * Total prompt input tokens (including cached reads and writes).
 */
input_tokens: number, cached_read_tokens: number, cached_write_tokens: number, output_tokens: number, };
