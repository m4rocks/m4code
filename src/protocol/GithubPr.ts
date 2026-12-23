// The protocol types: edited by hand, shared by the host and the client.
import type { GithubAutoMerge } from "./GithubAutoMerge";
import type { GithubCheck } from "./GithubCheck";
import type { GithubReviewer } from "./GithubReviewer";

/**
 * What only a pull request has: its branches, its size, and whether it can merge.
 */
export type GithubPr = { mergedBy: string | null, 
/**
 * `MERGEABLE` / `CONFLICTING` / `UNKNOWN`.
 */
mergeable: string, 
/**
 * `CLEAN` / `BLOCKED` / `BEHIND` / `DIRTY` / `UNSTABLE` / `DRAFT` / `UNKNOWN`.
 */
mergeState: string, headOid: string, headRepo: string, crossRepo: boolean, 
/**
 * The head branch is still there. Deleted after a merge, it can be restored.
 */
headExists: boolean, canDeleteBranch: boolean, canUpdateBranch: boolean, additions: number, deletions: number, files: number, commits: number, 
/**
 * Reviewers asked for a review who have not answered yet.
 */
requested: Array<string>, reviews: Array<GithubReviewer>, checks: Array<GithubCheck>, autoMerge: GithubAutoMerge | null, canAdminMerge: boolean, canAutoMerge: boolean, };
