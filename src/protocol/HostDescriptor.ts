// The protocol types: edited by hand, shared by the host and the client.
import type { MachineKind } from "./MachineKind";

/**
 * `GET /.well-known/m4code/host`, unauthenticated.
 */
export type HostDescriptor = { environmentId: string, hostName: string, address: string | null, protocolVersion: number, version: string, capabilities: Array<string>, pairingOpen: boolean, 
/**
 * What sort of computer it runs on. A host from before this field says nothing.
 */
machine: MachineKind | null, };
