// The protocol types: edited by hand, shared by the host and the client.

/**
 * One CLI prerequisite checked by the desktop setup wizard (`git`, `gh`, `node`).
 */
export type ToolCheck = { id: string, label: string, installed: boolean, authenticated: boolean | null, version: string | null, detail: string | null, };
