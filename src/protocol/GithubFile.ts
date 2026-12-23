// The protocol types: edited by hand, shared by the host and the client.
import type { GithubLine } from "./GithubLine";

/**
 * One changed file of a pull request, with the patch split into drawable lines.
 */
export type GithubFile = { path: string, 
/**
 * `added` / `modified` / `removed` / `renamed`, as REST spells it.
 */
status: string, additions: number, deletions: number, lines: Array<GithubLine>, 
/**
 * GitHub leaves the patch out of binary and very large files.
 */
noPatch: boolean, };
