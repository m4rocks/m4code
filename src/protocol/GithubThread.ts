// The protocol types: edited by hand, shared by the host and the client.

/**
 * A conversation on a line of the diff.
 */
export type GithubThread = { id: string, resolved: boolean, 
/**
 * The viewer may resolve it, or open it again.
 */
canResolve: boolean, canReply: boolean, };
