// The protocol types: edited by hand, shared by the host and the client.

/**
 * How a user message reached the conversation, when it was not typed into the composer and sent the usual way. The
 * client draws it as a small note above the message.
 */
export type EntryOrigin = { "kind": "steer" } | { "kind": "session", id: string, title: string, } | { "kind": "answer" } | { "kind": "worktree", label: string, } | { "kind": "limitHandoff", harness: string, } | { "kind": "limitResume" } | { "kind": "startupResume" } | { "kind": "githubCleanup" } | { "kind": "check" } | { "kind": "retry", model: string | null, thinking: string | null, };
