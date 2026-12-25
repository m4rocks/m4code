// The protocol types: edited by hand, shared by the host and the client.
import type { ClientKind } from "./ClientKind";

export type Device = { id: string, name: string, scopes: Array<string>, pairedAt: number, lastSeenAt: number | null, current: boolean, online: boolean, clientKind: ClientKind | null, 
/**
 * The id the client keeps across every host it pairs with, so one browser paired with three desktops is one client.
 */
clientId: string | null, 
/**
 * Whether this device is a linked peer's callback token (`peers.return_device_id`), rather than an interactive client.
 */
peerLink: boolean, };
