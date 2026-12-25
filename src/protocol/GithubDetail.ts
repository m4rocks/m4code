// The protocol types: edited by hand, shared by the host and the client.
import type { GithubEntry } from "./GithubEntry";
import type { GithubFile } from "./GithubFile";
import type { GithubItem } from "./GithubItem";
import type { GithubPr } from "./GithubPr";
import type { GithubReaction } from "./GithubReaction";

/**
 * `github.detail`: the item, its conversation, and for a pull request what it would take to merge.
 */
export type GithubDetail = { item: GithubItem, body: string, 
/**
 * The author's association with the repository.
 */
assoc: string, edited: boolean, locked: boolean, 
/**
 * The viewer wrote it.
 */
mine: boolean, canUpdate: boolean, canClose: boolean, 
/**
 * False for a merged pull request, and for a closed one whose branch is gone.
 */
canReopen: boolean, reactions: Array<GithubReaction>, timeline: Array<GithubEntry>, next: string | null, pr: GithubPr | null, 
/**
 * Empty for an issue, and for a pull request whose files GitHub would not hand over.
 */
files: Array<GithubFile>, };
