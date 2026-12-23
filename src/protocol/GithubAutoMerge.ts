// The protocol types: edited by hand, shared by the host and the client.

export type GithubAutoMerge = { who: string, 
/**
 * `MERGE` / `SQUASH` / `REBASE`.
 */
method: string, };
