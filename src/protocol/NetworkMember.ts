// The protocol types: edited by hand, shared by the host and the client.

/**
 * What a computer may do in the network. `full` controls the others and is controlled by them; `controlled` is only
 * controlled: it holds no way into another computer.
 */
export type NetworkAccess = "full" | "controlled";

/**
 * A computer (`host`, by its environment id) or a phone, browser or window (`client`, by its client id) that joined the
 * network, or was removed from it. Every full member keeps the same list.
 */
export type NetworkMember = { kind: "host" | "client", id: string, name: string, access: NetworkAccess, removed: boolean,
/** When it last joined by a pairing code; 0 for one linked before the network kept a list. */
joinedAt: number,
/** The device it was added from, in words, when known. */
addedBy: string | null,
/** Tokens given to it up to then are void, also after it joins again. */
revokedAt: number | null,
updatedAt: number,
/** The computer that made the last change. */
origin: string, };
