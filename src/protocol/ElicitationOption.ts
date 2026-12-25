// The protocol types: edited by hand, shared by the host and the client.

/**
 * One parsed option from an ACP form elicitation request.
 */
export type ElicitationOption = { value: string, label: string, description: string | null, };
