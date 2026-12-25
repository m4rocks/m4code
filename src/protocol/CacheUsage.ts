// The protocol types: edited by hand, shared by the host and the client.

/**
 * Cumulative and last-turn prompt-cache measurements for a session.
 */
export type CacheUsage = { turns: number, input_tokens: number, cached_read_tokens: number, cached_write_tokens: number, output_tokens: number, last_input_tokens: number, last_cached_read_tokens: number, last_cached_write_tokens: number, };
