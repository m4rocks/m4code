// The protocol types: edited by hand, shared by the host and the client.
import type { GithubReviewComment } from "./GithubReviewComment";

export type GithubReview = { author: string, 
/**
 * `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING`.
 */
state: string, body: string, created: number, comments: Array<GithubReviewComment>, };
