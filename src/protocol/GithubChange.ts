// The protocol types: edited by hand, shared by the host and the client.
import type { GithubMergeMethod } from "./GithubMergeMethod";
import type { GithubVerdict } from "./GithubVerdict";

/**
 * `github.change`: one thing done to an issue or pull request. `head` is the commit the user was looking at, so a
 * push that lands in between is never merged or approved unseen.
 */
export type GithubChange = { "type": "comment", body: string, } | { "type": "editComment", id: string, body: string, } | { "type": "deleteComment", id: string, } | { "type": "react", subject: string, content: string, on: boolean, } | { "type": "rename", title: string, } | { "type": "describe", body: string, } | { "type": "close", notPlanned: boolean, } | { "type": "reopen" } | { "type": "lock", on: boolean, } | { "type": "labels", names: Array<string>, } | { "type": "assignees", logins: Array<string>, } | { "type": "milestone", number: number | null, } | { "type": "reviewers", add: Array<string>, remove: Array<string>, } | { "type": "draft", id: string, on: boolean, } | { "type": "review", verdict: GithubVerdict, body: string, head: string, } | { "type": "lineComment", path: string, line: number, old: boolean, body: string, head: string, } | { "type": "reply", thread: string, body: string, } | { "type": "resolve", thread: string, on: boolean, } | { "type": "merge", method: GithubMergeMethod, head: string, } | { "type": "autoMerge", id: string, method: GithubMergeMethod | null, } | { "type": "updateBranch", head: string, } | { "type": "deleteBranch" } | { "type": "restoreBranch" } | { "type": "rerunChecks", head: string, };
