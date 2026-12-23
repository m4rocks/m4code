// The protocol types: edited by hand, shared by the host and the client.

export type PermissionOption = { id: string, name: string, 
/**
 * ACP's kind: allow_once, allow_always, reject_once, reject_always.
 */
kind: string, };
