// The protocol types: edited by hand, shared by the host and the client.
import type { GithubComment } from "./GithubComment";
import type { GithubCommit } from "./GithubCommit";
import type { GithubEvent } from "./GithubEvent";
import type { GithubReview } from "./GithubReview";

/**
 * One row of the conversation, in the order GitHub made it.
 */
export type GithubEntry = { "type": "comment", comment: GithubComment, } | { "type": "event", event: GithubEvent, } | { "type": "review", review: GithubReview, } | { "type": "commit", commit: GithubCommit, };
