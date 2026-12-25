// The protocol types: edited by hand, shared by the host and the client.

/**
 * `worktrees.switch`: the session moved, or it would leave uncommitted files behind and the client asks first.
 */
export type WorktreeSwitch = { "kind": "switched", folder: string, label: string, } | { "kind": "uncommitted", files: number, from: string, };
