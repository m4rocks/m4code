// The protocol types: edited by hand, shared by the host and the client.

export type GithubCheck = { name: string, 
/**
 * `SUCCESS` / `FAILURE` / `PENDING` / `NEUTRAL` / `SKIPPED` / `ERROR` / ...
 */
result: string, url: string, };
