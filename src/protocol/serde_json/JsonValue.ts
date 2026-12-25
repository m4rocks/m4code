// The protocol types: edited by hand, shared by the host and the client.

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]?: JsonValue } | null;
