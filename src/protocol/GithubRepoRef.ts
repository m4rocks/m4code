// The protocol types: edited by hand, shared by the host and the client.

export type GithubRepoRef = { owner: string, name: string, url: string, 
/**
 * The GitHub Enterprise host; `None` for github.com.
 */
host: string | null, };
