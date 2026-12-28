/**
 * GitHub through the user's own `gh` CLI, the same way m4code runs the user's own `claude`: `gh` owns the login, the
 * tokens and Enterprise hosts, so m4code stores no credentials. Request bodies go in as JSON on stdin, so user-written
 * markdown never meets argument quoting.
 */
import { statSync } from "node:fs";

import { Clock, Data, Effect } from "effect";

import type { GithubRepoRef } from "@/protocol/GithubRepoRef";
import type { GithubState } from "@/protocol/GithubState";

import { messageOf } from "../base/errors.ts";
import { run } from "../platform/command.ts";
import { findExecutable, loginPathEnv } from "../platform/find.ts";
import { parseStatus } from "./model.ts";
import { PULL_FILES_PAGE } from "./queries.ts";

/** `noCli`: `gh` is not installed. `signedOut`: not logged in, or the token expired. `notGithub`: the folder has no
 * GitHub remote. */
export type ErrKind = "noCli" | "signedOut" | "notGithub" | "other";

export class GhError extends Data.TaggedError("GhError")<{ readonly kind: ErrKind; readonly message: string }> {}

export const ghError = (message: string, kind: ErrKind = "other") => new GhError({ kind, message });

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** `gh` on PATH, or where the usual installers put it (a GUI-launched macOS app has a minimal PATH). */
export const locate: Effect.Effect<string | null> = Effect.map(
  findExecutable("gh"),
  (found) =>
    found ??
    ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "C:\\Program Files\\GitHub CLI\\gh.exe"].find(isFile) ??
    null,
);

/** A repository on github.com named `owner/name`. */
export function onGithub(full: string): GithubRepoRef | null {
  const at = full.indexOf("/");
  if (at < 0) return null;
  return { owner: full.slice(0, at), name: full.slice(at + 1), url: `https://github.com/${full}`, host: null };
}

export const fullName = (repo: GithubRepoRef) => `${repo.owner}/${repo.name}`;

/** Tokens `gh` handed out, per host (null is github.com), and when it was asked: a host with no login is asked again
 * after `MISS_FOR`. In memory only. */
const tokens = new Map<string | null, { token: string | null; at: number }>();
const MISS_FOR = 60_000;
/** How long reads use a login before asking `gh` which account is active now. */
const HIT_FOR = 60_000;
const API_TIMEOUT = 60_000;

export function classify(stderr: string): ErrKind {
  const s = stderr.toLowerCase();
  if (["gh auth login", "bad credentials", "http 401", "authentication token"].some((part) => s.includes(part))) return "signedOut";
  if (["none of the git remotes", "not a git repository", "no git remotes"].some((part) => s.includes(part))) return "notGithub";
  return "other";
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** Messages of a GraphQL `errors` array, joined; null when the text has none. */
export function graphqlErrors(text: string): string | null {
  const errors = (parseJson(text) as { errors?: unknown } | null | undefined)?.errors;
  if (!Array.isArray(errors)) return null;
  return errors.flatMap((e: { message?: unknown } | null) => (typeof e?.message === "string" ? [e.message] : [])).join("; ");
}

const answer = (text: string): Effect.Effect<unknown, GhError> =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (error) => ghError(`unexpected answer from gh: ${messageOf(error)}`),
  });

/** A `gh` bound to one working folder (and Enterprise host, if any). */
export interface Gh {
  readonly exe: string;
  readonly cwd: string;
  readonly host: string | null;
  /** How the API is reached directly; the global `fetch` but in tests. */
  readonly fetch?: typeof fetch;
  /** How long a call that only reads may take; `API_TIMEOUT` but in tests. */
  readonly patienceMs?: number;
}

export const gh = (exe: string, cwd: string, host: string | null = null): Gh => ({ exe, cwd, host });

const hostArgs = (at: Gh) => (at.host === null ? [] : ["--hostname", at.host]);

/** Run `gh <args>`; answers stdout. GraphQL errors arrive as JSON on stdout with a non-zero exit, so both streams are
 * searched for the message. A call that `reads` is given up after a while; one that writes is let finish, since ending
 * it half way would leave nobody knowing what was done. */
const runGh = (at: Gh, args: readonly string[], reads: boolean, input?: string): Effect.Effect<string, GhError> =>
  Effect.gen(function* () {
    let cwd = false;
    try {
      cwd = statSync(at.cwd).isDirectory();
    } catch {
      // Gone: `gh` runs where the app does.
    }
    const env = { ...(yield* loginPathEnv), GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };
    const ran = run(at.exe, args, { env, ...(cwd ? { cwd: at.cwd } : {}), ...(input === undefined ? {} : { input }) }).pipe(
      Effect.mapError((error) => {
        const missing = (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
        return ghError(`could not run gh: ${error.message}`, missing ? "noCli" : "other");
      }),
    );
    const out = yield* reads
      ? Effect.timeoutOrElse(ran, {
          duration: at.patienceMs ?? API_TIMEOUT,
          orElse: () => Effect.fail(ghError("GitHub CLI (gh) did not answer in time. Try again.")),
        })
      : ran;
    const stdout = out.stdout.toString("utf8");
    if (out.code === 0) return stdout;
    // In its own words, or by how it ended when it said nothing, as a gh that crashed does.
    const message = graphqlErrors(stdout) || out.stderr.trim() || stdout.trim() || `gh said nothing and ended with ${out.code ?? "no exit code"}`;
    return yield* ghError(message, classify(`${out.stderr}\n${message}`));
  });

const api = (at: Gh, args: readonly string[], reads: boolean, input?: string) => runGh(at, ["api", ...hostArgs(at), ...args], reads, input);

/** The login `gh` holds for this host, asked for once and kept in memory only (never written anywhere). A write asks
 * again: `gh auth switch` leaves the old login valid, and a comment must not go out under it. */
const token = (at: Gh, fresh: boolean): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const known = tokens.get(at.host);
    const age = known ? (yield* Clock.currentTimeMillis) - known.at : 0;
    if (known?.token && !fresh && age < HIT_FOR) return known.token;
    if (known && known.token === null && age < MISS_FOR) return null;
    const found = yield* runGh(at, ["auth", "token", ...hostArgs(at)], true).pipe(
      Effect.map((out) => out.trim() || null),
      Effect.orElseSucceed(() => null),
    );
    tokens.set(at.host, { token: found, at: yield* Clock.currentTimeMillis });
    return found;
  });

/** Straight to the GitHub API over pooled connections, skipping a `gh` process per call. Null means "ask `gh`
 * instead": no token, a rejected token, or (only when `safe`, i.e. nothing was changed) a failed request. */
const fast = (at: Gh, method: string, path: string, body: string | undefined, safe: boolean): Effect.Effect<string | null, GhError> =>
  Effect.gen(function* () {
    const login = yield* token(at, !safe);
    if (login === null) return null;
    const rest = path.replace(/^\/+/, "");
    const url =
      at.host === null
        ? `https://api.github.com/${rest}`
        : rest === "graphql"
          ? `https://${at.host}/api/graphql`
          : `https://${at.host}/api/v3/${rest}`;
    const got = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await (at.fetch ?? fetch)(url, {
          method,
          signal: AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT)]),
          headers: {
            Authorization: `Bearer ${login}`,
            "User-Agent": "m4code",
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
          },
          ...(method === "GET" ? {} : { body: body ?? "" }),
        });
        return { status: response.status, text: response.status === 401 ? "" : await response.text() };
      },
      catch: (error) => ghError(`request to GitHub failed: ${messageOf(error)}`),
    }).pipe(Effect.catch((error) => (safe ? Effect.succeed(null) : Effect.fail(error))));
    if (got === null) return null;
    if (got.status === 401) {
      tokens.delete(at.host);
      // A read falls back to `gh`, which asks again; a write is never sent twice, so it reports the failure.
      return safe ? null : yield* ghError("GitHub rejected the saved sign-in; nothing was changed.", "signedOut");
    }
    if (got.status < 300) return got.text;
    const said = (parseJson(got.text) as { message?: unknown } | null | undefined)?.message;
    const message = graphqlErrors(got.text) || (typeof said === "string" ? said : `HTTP ${got.status}`);
    return yield* ghError(message, classify(message));
  });

/** Run a GraphQL query or mutation; answers its `data`. */
export const graphql = (at: Gh, query: string, variables: unknown): Effect.Effect<unknown, GhError> =>
  Effect.gen(function* () {
    const body = JSON.stringify({ query, variables });
    const safe = !query.trimStart().startsWith("mutation");
    const text = (yield* fast(at, "POST", "graphql", body, safe)) ?? (yield* api(at, ["graphql", "--input", "-"], safe, body));
    const value = yield* answer(text);
    const errors = graphqlErrors(text);
    if (errors) return yield* ghError(errors, classify(errors));
    return (value as { data?: unknown } | null)?.data ?? null;
  });

/** REST call. An empty answer (204) is null. */
export const rest = (
  at: Gh,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Effect.Effect<unknown, GhError> =>
  Effect.gen(function* () {
    const text = body === undefined || body === null ? undefined : JSON.stringify(body);
    const args = ["-X", method, path, ...(text === undefined ? [] : ["--input", "-"])];
    const out = (yield* fast(at, method, path, text, method === "GET")) ?? (yield* api(at, args, method === "GET", text));
    return out.trim() === "" ? null : yield* answer(out);
  });

/** The title and state GitHub holds for an issue or pull request. */
export const itemStatus = (at: Gh, repo: GithubRepoRef, number: number): Effect.Effect<[string, GithubState], GhError> =>
  Effect.gen(function* () {
    const found = parseStatus(yield* rest(at, "GET", `repos/${fullName(repo)}/issues/${number}`));
    return found ?? (yield* ghError("unexpected answer from GitHub"));
  });

/** `gh pr checkout <n>` in this folder. */
export const checkout = (at: Gh, number: number): Effect.Effect<void, GhError> =>
  Effect.asVoid(runGh(at, ["pr", "checkout", String(number)], false));

/** Which GitHub repository this folder is (resolved by `gh` from the git remotes). */
export const repository = (at: Gh): Effect.Effect<GithubRepoRef, GhError> =>
  Effect.gen(function* () {
    const text = yield* runGh(at, ["repo", "view", "--json", "nameWithOwner,url"], true);
    const value = (yield* Effect.try({
      try: () => JSON.parse(text) as { url?: unknown; nameWithOwner?: unknown } | null,
      catch: (error) => ghError(messageOf(error)),
    })) ?? {};
    const url = typeof value.url === "string" ? value.url : "";
    const found = typeof value.nameWithOwner === "string" ? onGithub(value.nameWithOwner) : null;
    if (found === null) return yield* ghError("no repository");
    const host = url.split("://")[1]?.split("/")[0];
    return { owner: found.owner, name: found.name, url, host: host === undefined || host === "github.com" ? null : host };
  });

/** Files of a pull request (REST: GraphQL does not expose patches), up to `pages` pages. */
export const pullFiles = (at: Gh, repo: GithubRepoRef, number: number, pages: number): Effect.Effect<unknown[], GhError> =>
  Effect.gen(function* () {
    const all: unknown[] = [];
    for (let page = 1; page <= pages; page++) {
      const path = `repos/${fullName(repo)}/pulls/${number}/files?per_page=${PULL_FILES_PAGE}&page=${page}`;
      const found = yield* rest(at, "GET", path);
      const batch: unknown[] = Array.isArray(found) ? found : [];
      all.push(...batch);
      if (batch.length < PULL_FILES_PAGE) break;
    }
    return all;
  });
