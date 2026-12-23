// The protocol types: edited by hand, shared by the host and the client.
import type { GithubItem } from "./GithubItem";

/**
 * One page of a search, with the open and closed counts of the same search for the two tabs.
 */
export type GithubPage = { items: Array<GithubItem>, total: number, open: number, closed: number, 
/**
 * Cursor for the next page; `None` on the last one.
 */
next: string | null, };
