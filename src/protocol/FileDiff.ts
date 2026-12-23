// The protocol types: edited by hand, shared by the host and the client.

export type FileDiff = { path: string, oldPath: string | null, old: string | null, new: string | null, binary: boolean, };
