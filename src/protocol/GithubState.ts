// The protocol types: edited by hand, shared by the host and the client.

/**
 * An issue is never merged; a pull request is `closed` or `merged`, never open-and-closed.
 */
export type GithubState = "open" | "closed" | "merged";
