import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubPage } from "@/protocol/GithubPage";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { call } from "@/runtime/api";

import type { ItemsParams } from "./pane.logic";

/**
 * The GitHub pane's own methods. The host answers them through the user's `gh`, so nothing here holds a
 * credential; a `gh` failure arrives as `unsupported` (not installed), `unauthorized` (not signed in) or
 * `not_found` (the folder has no GitHub remote), which is what the pane draws its states from.
 */

export function githubRepo(cwd: string): Promise<GithubRepo> {
  return call<GithubRepo>("github.repo", { cwd });
}

export function githubItems(params: ItemsParams & { cwd: string }): Promise<GithubPage> {
  return call<GithubPage>("github.items", { ...params });
}

export function githubDetail(cwd: string, number: number): Promise<GithubDetail> {
  return call<GithubDetail>("github.detail", { cwd, number });
}

export function githubComment(cwd: string, number: number, body: string): Promise<null> {
  return call<null>("github.comment", { cwd, number, body });
}

/** `gh pr checkout <n>` in the folder; answers with the branch it left checked out. */
export function githubCheckout(cwd: string, number: number): Promise<string> {
  return call<string>("github.checkout", { cwd, number });
}
