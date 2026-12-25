// The protocol types: edited by hand, shared by the host and the client.

export type GithubReviewer = { who: string, 
/**
 * `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING`.
 */
state: string, };
