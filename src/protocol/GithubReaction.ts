// The protocol types: edited by hand, shared by the host and the client.

export type GithubReaction = { 
/**
 * GitHub's name for it: `THUMBS_UP`, `HEART`, ...
 */
content: string, count: number, mine: boolean, };
