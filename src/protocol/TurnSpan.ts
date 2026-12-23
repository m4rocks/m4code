// The protocol types: edited by hand, shared by the host and the client.

/**
 * One turn's run: where in the conversation it started and how long it took.
 */
export type TurnSpan = { 
/**
 * The first entry the turn added: its message, or what the agent wrote when it took up work on its own.
 */
entryIndex: number, startedAt: number, 
/**
 * Unset while the turn runs.
 */
endedAt: number | null, };
