// The protocol types: edited by hand, shared by the host and the client.

/** How a session was tucked away: closed, snoozed or neither. `snoozedUntil` is 0 for an unsnooze, which keeps it apart
 * from a reopen that older desktops can read, and is absent from apps that only closed. */
export type CloseChange = { hostId: string, id: string, guard: number, order: number, op: string, closedAt: number | null, snoozedUntil?: number | null, lastActivity: number, };
