// The protocol types: edited by hand, shared by the host and the client.

/**
 * The sort of computer a host runs on, which a client shows as its icon. A `server` is one whose m4code has no window,
 * whatever its hardware. Hosts up to beta.13 refuse that word, so it never stands in `HostDescriptor.machine` (where the
 * `headless` capability says it) nor in the `machine` fields of a sync payload (where `server` flags beside them do).
 */
export type MachineKind = "laptop" | "desktop" | "server";
