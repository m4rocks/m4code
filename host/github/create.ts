/** `git.createPr`: a pull request for the branch a checkout has out. */
import { Effect } from "effect";

import type { GithubRepoRef } from "@/protocol/GithubRepoRef";

import { type Failure, failure, refuse, type RpcError } from "../base/errors.ts";
import { pushBranch } from "../git/changes.ts";
import { git, gitMaybe } from "../git/exec.ts";
import { withoutAgentCredits } from "../git/message.ts";
import { currentBranch, root } from "../git/root.ts";
import { fullName, type Gh, gh as ghAt, graphql, locate, repository, rest } from "./cli.ts";
import { get } from "./model.ts";
import { M_CREATE_PR } from "./queries.ts";

/** The GraphQL id of a repository, which `createPullRequest` takes. */
const REPOSITORY_ID = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}";

/** Whether origin has every commit of the current branch. No upstream: origin has not got this branch yet. */
const pushed = (tree: string): Effect.Effect<boolean> =>
  git(tree, ["rev-list", "--count", "@{u}..HEAD"]).pipe(
    Effect.map((count) => count.trim() === "0"),
    Effect.orElseSucceed(() => false),
  );

/** The branch a pull request from here goes into: origin's default. */
const baseBranch = (at: Gh, repo: GithubRepoRef): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const head = yield* gitMaybe(at.cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    const name = head?.trim().replace(/^(?:origin\/)+/, "");
    if (name) return name;
    const answer = yield* rest(at, "GET", `repos/${fullName(repo)}`).pipe(Effect.mapError((error) => failure(error.message)));
    const found = get(answer, "default_branch");
    return typeof found === "string" ? found : yield* failure("GitHub did not say which branch is the default.");
  });

/** Open the pull request and answer its address, pushing the branch first when origin lacks some of it. */
export const openPr = (at: Gh, title: string, body: string, draft: boolean): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const said = (error: { message: string }) => failure(error.message);
    const repo = yield* repository(at).pipe(Effect.mapError(said));
    const tree = yield* root(at.cwd);
    // GitHub can only open a pull request for a branch it can see.
    if (!(yield* pushed(tree))) yield* pushBranch(tree);
    const head = yield* currentBranch(tree);
    const base = yield* baseBranch(at, repo);
    const found = yield* graphql(at, REPOSITORY_ID, { owner: repo.owner, name: repo.name }).pipe(Effect.mapError(said));
    const id = get(found, "repository", "id");
    if (typeof id !== "string") return yield* failure("GitHub did not say which repository this is.");
    const variables = { repo: id, base, head, title, body, draft };
    const answer = yield* graphql(at, M_CREATE_PR, variables).pipe(Effect.mapError(said));
    const number = get(answer, "createPullRequest", "pullRequest", "number");
    if (typeof number !== "number") return yield* failure("GitHub did not say which pull request it opened.");
    return `${repo.url}/pull/${number}`;
  });

/** The title of a new pull request, checked before the folder is. */
export const checkTitle = (raw: string): Effect.Effect<string, RpcError> => {
  const title = raw.trim();
  return title === "" ? Effect.fail(refuse("bad_request", "A pull request needs a title.")) : Effect.succeed(title);
};

/** `git.createPr`, with a title `checkTitle` answered. `stripCredits` is the user's `disableAgentAttribution`
 * setting. */
export const createPr = (options: {
  readonly cwd: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly stripCredits: boolean;
}): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const exe = yield* locate;
    if (exe === null) return yield* failure("The GitHub CLI (gh) is not installed.");
    const body = options.stripCredits ? withoutAgentCredits(options.body) : options.body;
    return yield* openPr(ghAt(exe, options.cwd), options.title, body, options.draft);
  });
