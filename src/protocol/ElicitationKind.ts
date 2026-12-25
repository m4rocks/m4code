// The protocol types: edited by hand, shared by the host and the client.

/**
 * How an elicitation field's selected option value is serialized into `content`.
 */
export type ElicitationKind = "Choice" | "MultiChoice" | "Boolean" | "Text" | { "Number": { whole: boolean, } };
