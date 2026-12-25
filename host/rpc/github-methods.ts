import { Effect } from "effect";

import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubKind } from "@/protocol/GithubKind";
import type { GithubMergeMethod } from "@/protocol/GithubMergeMethod";
import type { GithubRepo } from "@/protocol/GithubRepo";
import type { GithubVerdict } from "@/protocol/GithubVerdict";

import { refuse, type RpcError } from "../base/errors.ts";
import { at } from "../base/json.ts";
import { branchAt, detect } from "../git/info.ts";
import * as change from "../github/change.ts";
import * as cli from "../github/cli.ts";
import * as model from "../github/model.ts";
import * as query from "../github/queries.ts";
import type { Host } from "../host.ts";
import * as d from "../store/decode.ts";
import type { Area } from "./dispatch.ts";
import { workerFolder } from "./git-methods.ts";
import { read } from "./params.ts";

const strings = d.array(d.string);
const merge = d.variant<GithubMergeMethod>(["merge", "squash", "rebase"]);
export const decodeChange: d.Decoder<GithubChange> = (raw): GithubChange => {
  const p = d.object(raw);
  const type = d.required(p, "type", d.string);
  const s = (key: string) => d.required(p, key, d.string);
  const b = (key: string) => d.required(p, key, d.boolean);
  switch (type) {
    case "comment":
    case "describe":
      return { type, body: s("body") };
    case "editComment":
      return { type, id: s("id"), body: s("body") };
    case "deleteComment":
      return { type, id: s("id") };
    case "react":
      return { type, subject: s("subject"), content: s("content"), on: b("on") };
    case "rename":
      return { type, title: s("title") };
    case "close":
      return { type, notPlanned: b("notPlanned") };
    case "reopen":
    case "deleteBranch":
    case "restoreBranch":
      return { type };
    case "lock":
      return { type, on: b("on") };
    case "labels":
      return { type, names: d.required(p, "names", strings) };
    case "assignees":
      return { type, logins: d.required(p, "logins", strings) };
    case "milestone":
      return { type, number: d.maybe(p, "number", d.u32) };
    case "reviewers":
      return { type, add: d.required(p, "add", strings), remove: d.required(p, "remove", strings) };
    case "draft":
      return { type, id: s("id"), on: b("on") };
    case "review":
      return {
        type,
        verdict: d.required(p, "verdict", d.variant<GithubVerdict>(["approve", "requestChanges"])),
        body: s("body"),
        head: s("head"),
      };
    case "lineComment":
      return { type, path: s("path"), line: d.required(p, "line", d.u32), old: b("old"), body: s("body"), head: s("head") };
    case "reply":
      return { type, thread: s("thread"), body: s("body") };
    case "resolve":
      return { type, thread: s("thread"), on: b("on") };
    case "merge":
      return { type, method: d.required(p, "method", merge), head: s("head") };
    case "autoMerge":
      return { type, id: s("id"), method: d.maybe(p, "method", merge) };
    case "updateBranch":
    case "rerunChecks":
      return { type, head: s("head") };
    default:
      throw new d.Invalid(`unknown variant \`${type}\``);
  }
};
const failure = (e: cli.GhError): RpcError =>
  refuse(
    e.kind === "noCli"
      ? "unsupported"
      : e.kind === "signedOut"
        ? "unauthorized"
        : e.kind === "notGithub"
          ? "not_found"
          : "failed",
    e.message,
  );
const ghCall = <A>(work: Effect.Effect<A, cli.GhError>) => work.pipe(Effect.mapError(failure));
const needsText = (value: string, message: string): Effect.Effect<void, RpcError> =>
  value.trim() === "" ? refuse("bad_request", message) : Effect.void;

interface Filters {
  readonly state: string;
  readonly search: string | null;
  readonly author: string | null;
  readonly label: string | null;
  readonly assignee: string | null;
  readonly milestone: string | null;
}
export function searchText(filters: Filters): string {
  let q = `is:${filters.state}`;
  for (const key of ["author", "label", "assignee", "milestone"] as const) {
    const value = filters[key]?.trim();
    if (value) q += ` ${key}:${model.quote(value)}`;
  }
  if (filters.search?.trim()) q += ` ${filters.search.trim()}`;
  return q;
}
export interface GithubNeeds {
  readonly gh?: (cwd: string) => Effect.Effect<cli.Gh, RpcError>;
}

export const githubMethods =
  (host: { readonly folders: Pick<Host["folders"], "allows"> }, needs: GithubNeeds = {}): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const ghIn =
        needs.gh ??
        ((cwd: string) =>
          Effect.gen(function* () {
            const exe = yield* cli.locate;
            if (exe === null) return yield* refuse("unsupported", "GitHub needs the `gh` command, which is not installed.");
            return cli.gh(exe, cwd);
          }));
      const connect = (cwd: string, requested: string | null) =>
        Effect.gen(function* () {
          if (requested !== null && !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(requested))
            return yield* refuse("bad_request", "Invalid GitHub repository.");
          const gh = yield* ghIn(cwd);
          const repo = requested === null ? yield* ghCall(cli.repository(gh)) : cli.onGithub(requested);
          if (repo === null) return yield* refuse("bad_request", "Invalid GitHub repository.");
          return [{ ...gh, host: repo.host }, repo] as const;
        });
      if (
        ![
          "github.repo",
          "github.items",
          "github.detail",
          "github.choices",
          "github.change",
          "github.createIssue",
          "github.checkout",
        ].includes(method)
      )
        return yield* refuse("unsupported", `Unknown method ${method}.`);
      const p = yield* read(params, (p) => ({
        cwd: d.required(p, "cwd", d.string),
        repo: method === "github.checkout" ? null : d.maybe(p, "repo", d.string),
        number: ["github.detail", "github.change", "github.checkout"].includes(method) ? d.required(p, "number", d.u32) : 0,
        after: ["github.detail", "github.items"].includes(method) ? d.maybe(p, "after", d.string) : null,
        kind: method === "github.items" ? d.required(p, "kind", d.string) : "issues",
        state: method === "github.items" ? d.required(p, "state", d.string) : "open",
        search: method === "github.items" ? d.maybe(p, "search", d.string) : null,
        author: method === "github.items" ? d.maybe(p, "author", d.string) : null,
        label: method === "github.items" ? d.maybe(p, "label", d.string) : null,
        assignee: method === "github.items" ? d.maybe(p, "assignee", d.string) : null,
        milestone: method === "github.items" ? d.maybe(p, "milestone", d.string) : null,
        title: method === "github.createIssue" ? d.required(p, "title", d.string) : "",
        body: method === "github.createIssue" ? d.required(p, "body", d.string) : "",
        change: method === "github.change" ? d.required(p, "change", decodeChange) : null,
      }));
      if (method === "github.items") {
        if (p.kind !== "issues" && p.kind !== "pulls")
          return yield* refuse("bad_request", `Kind must be issues or pulls, not ${p.kind}.`);
        if (!["open", "closed", "merged"].includes(p.state))
          return yield* refuse("bad_request", `State must be open, closed or merged, not ${p.state}.`);
      }
      const wanted = p.change;
      if (wanted !== null) {
        if (["comment", "editComment", "lineComment", "reply"].includes(wanted.type) && "body" in wanted)
          yield* needsText(wanted.body, "A comment needs some text.");
        if (wanted.type === "review" && wanted.verdict === "requestChanges")
          yield* needsText(wanted.body, "Say what should change first.");
        if (wanted.type === "rename") yield* needsText(wanted.title, "A title needs some text.");
      }
      if (method === "github.createIssue") yield* needsText(p.title, "An issue needs a title.");
      const cwd = yield* workerFolder(host.folders, p.cwd);
      const [gh, repo] = yield* connect(cwd, p.repo);
      const vars = { owner: repo.owner, name: repo.name };
      switch (method) {
        case "github.repo": {
          const info = model.parseRepo(yield* ghCall(cli.graphql(gh, query.REPO_QUERY, vars)));
          if (info === null) return yield* refuse("not_found", `GitHub has no repository ${cli.fullName(repo)}.`);
          const git = p.repo === null ? yield* detect(cwd) : null;
          return { repo, info, branch: git === null ? null : branchAt(git, cwd) } satisfies GithubRepo;
        }
        case "github.items": {
          const kind = p.kind as GithubKind;
          const q = searchText(p);
          const full = cli.fullName(repo);
          return model.parsePage(
            yield* ghCall(
              cli.graphql(gh, query.LIST_QUERY, {
                q: model.scoped(full, kind, q),
                qa: model.scoped(full, kind, model.setState(q, "open")),
                qb: model.scoped(full, kind, model.setState(q, "closed")),
                after: p.after,
              }),
            ),
          );
        }
        case "github.detail": {
          const detail = model.parseDetail(
            yield* ghCall(cli.graphql(gh, query.DETAIL_QUERY, { ...vars, number: p.number, after: p.after })),
          );
          if (detail === null) return yield* refuse("not_found", `GitHub has no issue or pull request #${p.number}.`);
          if (detail.pr !== null && p.after === null) {
            // A failed file page must not blank the conversation that already arrived: the Files tab says GitHub did
            // not hand them over. Later timeline pages carry no files; the first page's are the ones the client keeps.
            const files = yield* cli
              .pullFiles(gh, repo, p.number, 3)
              .pipe(
                Effect.catch((error) =>
                  Effect.as(
                    Effect.logWarning("could not read a pull request's files", { number: p.number, why: error.message }),
                    null,
                  ),
                ),
              );
            if (files !== null) detail.files = model.parseFiles(files);
          }
          return detail;
        }
        case "github.choices":
          return model.parseChoices(yield* ghCall(cli.graphql(gh, query.CHOICES_QUERY, vars)));
        case "github.change":
          if (wanted !== null) yield* ghCall(change.apply(gh, repo, p.number, wanted));
          return null;
        case "github.createIssue": {
          const answer = yield* ghCall(
            cli.rest(gh, "POST", `repos/${cli.fullName(repo)}/issues`, { title: p.title.trim(), body: p.body }),
          );
          const number = at(answer, "number");
          if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0)
            return yield* refuse("failed", "GitHub did not say which issue it opened.");
          return number;
        }
        case "github.checkout": {
          yield* ghCall(cli.checkout(gh, p.number));
          const git = yield* detect(cwd);
          return git === null ? "" : (branchAt(git, cwd) ?? "");
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
