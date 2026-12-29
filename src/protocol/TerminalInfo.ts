// The protocol types: edited by hand, shared by the host and the client.

/**
 * One terminal of the caller's `terminal.list`: a PTY the host runs for its owner.
 */
export type TerminalInfo = { id: string, cwd: string, cols: number, rows: number, attached: boolean, exited: boolean, code?: number | null, createdAt: number, lastActivityAt: number, seq: number, };
