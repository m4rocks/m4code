// The protocol types: edited by hand, shared by the host and the client.

export type CloseChange = { hostId: string, id: string, guard: number, order: number, op: string, closedAt: number | null, lastActivity: number, };
