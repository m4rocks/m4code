import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubPage } from "@/protocol/GithubPage";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { callForSession } from "@/runtime/api";

import type { ItemsParams } from "./pane.logic";

/**
 * The GitHub pane's own methods. Calls route to the active session's owning host (`callForSession`), so inspecting a
 * remote session talks to `gh` on that machine.
 */

export function githubRepo(cwd: string, hostId?: string | null, repo?: string | null): Promise<GithubRepo> {
  return callForSession<GithubRepo>("github.repo", { cwd, repo }, hostId);
}

export function githubItems(params: ItemsParams & { cwd: string; after?: string }, hostId?: string | null, repo?: string | null): Promise<GithubPage> {
  return callForSession<GithubPage>("github.items", { ...params, repo }, hostId);
}

export function githubDetail(cwd: string, number: number, hostId?: string | null, repo?: string | null, after?: string): Promise<GithubDetail> {
  return callForSession<GithubDetail>("github.detail", { cwd, number, repo, after }, hostId);
}

export function githubComment(cwd: string, number: number, body: string, hostId?: string | null, repo?: string | null): Promise<null> {
  return callForSession<null>("github.comment", { cwd, number, body, repo }, hostId);
}

export function githubSetState(cwd: string, number: number, pull: boolean, open: boolean, hostId: string | null): Promise<null> {
  return callForSession<null>("github.setState", { cwd, number, pull, open }, hostId);
}

/** `gh pr checkout <n>` in the folder; answers with the branch it left checked out. */
export function githubCheckout(cwd: string, number: number, hostId?: string | null): Promise<string> {
  return callForSession<string>("github.checkout", { cwd, number }, hostId);
}
