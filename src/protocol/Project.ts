// The protocol types: edited by hand, shared by the host and the client.

export type Project = { id: string, name: string, path: string, branch: string | null, remote: string | null, trusted: boolean, addedAt: number, };
