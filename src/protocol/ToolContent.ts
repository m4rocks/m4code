// The protocol types: edited by hand, shared by the host and the client.

export type ToolContent = { "Text": string } | { "Image": { mime: string, data: string, } } | { "Diff": { path: string, old: string | null, new: string, } };
