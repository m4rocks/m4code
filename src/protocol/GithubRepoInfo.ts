// The protocol types: edited by hand, shared by the host and the client.

/**
 * What the viewer may do in the repository; the pane hides what they cannot.
 */
export type GithubRepoInfo = { id: string, private: boolean, 
/**
 * The signed-in login.
 */
viewer: string, 
/**
 * `ADMIN` / `MAINTAIN` / `WRITE` / `TRIAGE` / `READ`.
 */
permission: string, issuesEnabled: boolean, allowMerge: boolean, allowSquash: boolean, allowRebase: boolean, deleteBranchOnMerge: boolean, allowAutoMerge: boolean, defaultBranch: string, 
/**
 * Triage and up may label, assign and comment.
 */
canTriage: boolean, 
/**
 * Write and up may merge.
 */
canWrite: boolean, };
