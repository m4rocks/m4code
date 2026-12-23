// The protocol types: edited by hand, shared by the host and the client.
import type { GithubKind } from "./GithubKind";
import type { GithubLabel } from "./GithubLabel";
import type { GithubMilestone } from "./GithubMilestone";
import type { GithubState } from "./GithubState";
import type { GithubUser } from "./GithubUser";

/**
 * One row of the list, which is also the header of a detail.
 */
export type GithubItem = { kind: GithubKind, id: string, number: number, title: string, state: GithubState, 
/**
 * Closed as "not planned" (issues only).
 */
notPlanned: boolean, draft: boolean, url: string, author: string, 
/**
 * Unix seconds.
 */
created: number, updated: number, comments: number, labels: Array<GithubLabel>, assignees: Array<GithubUser>, milestone: GithubMilestone | null, 
/**
 * `APPROVED` / `CHANGES_REQUESTED` / `REVIEW_REQUIRED`.
 */
review: string | null, 
/**
 * `SUCCESS` / `FAILURE` / `PENDING` / `EXPECTED` of the last commit.
 */
checks: string | null, head: string, base: string, };
