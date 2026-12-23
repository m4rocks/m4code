// The protocol types: edited by hand, shared by the host and the client.

/**
 * A field of the same form that holds a typed answer to another field, which then takes `value`, as an agent offers
 * for an answer of the user's own (`ProtocolHooks::elicitation_note`).
 */
export type ElicitationNote = { field: string, value: string | null, };
