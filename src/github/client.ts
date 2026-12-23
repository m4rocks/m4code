import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubChoices } from "@/protocol/GithubChoices";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubPage } from "@/protocol/GithubPage";
import type { GithubRepo } from "@/protocol/GithubRepo";
import { callForSession } from "@/runtime/api";

import type { ItemsParams } from "./pane.logic";

/**
 * The GitHub pane's own methods. Calls route to the active session's owning host (`callForSession`), so inspecting a
 * remote session talks to `gh` on that machine. `repo` is another repository than the folder's, as `owner/name`.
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

/** What the labels, people and milestone pickers offer. */
export function githubChoices(cwd: string, hostId?: string | null, repo?: string | null): Promise<GithubChoices> {
  return callForSession<GithubChoices>("github.choices", { cwd, repo }, hostId);
}

export function githubChange(cwd: string, number: number, change: GithubChange, hostId?: string | null, repo?: string | null): Promise<null> {
  return callForSession<null>("github.change", { cwd, number, change, repo }, hostId);
}

/** Answers with the number of the issue it opened. */
export function githubCreateIssue(cwd: string, title: string, body: string, hostId?: string | null, repo?: string | null): Promise<number> {
  return callForSession<number>("github.createIssue", { cwd, title, body, repo }, hostId);
}

/** `gh pr checkout <n>` in the folder; answers with the branch it left checked out. */
export function githubCheckout(cwd: string, number: number, hostId?: string | null): Promise<string> {
  return callForSession<string>("github.checkout", { cwd, number }, hostId);
}
