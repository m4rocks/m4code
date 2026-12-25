// The protocol types: edited by hand, shared by the host and the client.
import type { GithubState } from "./GithubState";

/**
 * A GitHub issue or pull request attached to a session (from live tool calls or the host).
 */
export type AttachedGithub = { 
/**
 * `owner/name` of another repository; `None` means the session's own repository.
 */
repo?: string, pull: boolean, number: number, title?: string, state?: GithubState, };
