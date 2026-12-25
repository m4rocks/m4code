// The protocol types: edited by hand, shared by the host and the client.
import type { GithubThread } from "./GithubThread";

export type GithubReviewComment = { id: string, 
/**
 * The comment this one answers; `None` starts a thread.
 */
replyTo: string | null, 
/**
 * The thread a comment started, when GitHub named it (the first 100 of a pull request).
 */
thread: GithubThread | null, author: string, created: number, body: string, path: string, line: number | null, 
/**
 * The last lines of the hunk the comment sits on.
 */
hunk: string, outdated: boolean, };
