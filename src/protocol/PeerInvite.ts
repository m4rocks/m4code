// The protocol types: edited by hand, shared by the host and the client.

/**
 * A short-lived pairing invitation brokered by a linked peer so another client can connect directly.
 */
export type PeerInvite = { hostId: string, hostName: string, address: string, code: string, expiresAt: number, };
