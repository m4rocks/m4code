// The protocol types: edited by hand, shared by the host and the client.
import type { GithubRepoInfo } from "./GithubRepoInfo";
import type { GithubRepoRef } from "./GithubRepoRef";

/**
 * `github.repo`: the repository of a folder, its permissions, and the branch that folder has out.
 */
export type GithubRepo = { repo: GithubRepoRef, info: GithubRepoInfo, branch: string | null, };
