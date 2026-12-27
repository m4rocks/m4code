import { statSync } from "node:fs";
import { resolve } from "node:path";

import { Effect } from "effect";

import type { FileDiff } from "@/protocol/FileDiff";

import { refuse, RpcError } from "../base/errors.ts";
import type { Access } from "../files/access.ts";
import { commit, prepareCommit, pull, push, putFile, checkSwitchName, switchTo } from "../git/changes.ts";
import { branches } from "../git/commit.ts";
import { checkpointDiff, checkpointFiles, diffFiles } from "../git/diff.ts";
import { generateMessage } from "../git/message.ts";
import { checkDiffPath, relative, relatives } from "../git/paths.ts";
import { root } from "../git/root.ts";
import { status } from "../git/status.ts";
import { checkTitle, createPr } from "../github/create.ts";
import { samePlace } from "../threads/history.ts";
import type { Host } from "../host.ts";
import * as d from "../store/decode.ts";
import type { Area } from "./dispatch.ts";
import { notFound, read } from "./params.ts";

/** Git and worktree calls share the worker's cwd guard and its error ordering. */
export const workerFolder = (access: Pick<Host["folders"], "allows">, raw: string): Effect.Effect<string, RpcError> =>
  Effect.suspend(() => {
    const path = resolve(raw);
    if (!access.allows(path)) return refuse("forbidden", `${path} is outside the folders this host may work in.`);
    try {
      if (statSync(path).isDirectory()) return Effect.succeed(path);
    } catch {
      /* Missing folders have the same refusal. */
    }
    return refuse("not_found", `${path} is not a folder.`);
  });
const failed = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, RpcError> =>
  effect.pipe(Effect.mapError((e) => (e instanceof RpcError ? e : refuse("failed", e.message))));
const strings = d.array(d.string);
const fileDiff: d.Decoder<FileDiff> = (raw) => {
  const p = d.object(raw);
  return {
    path: d.required(p, "path", d.string),
    oldPath: d.maybe(p, "oldPath", d.string),
    old: d.maybe(p, "old", d.string),
    new: d.maybe(p, "new", d.string),
    binary: d.required(p, "binary", d.boolean),
  };
};

export const gitMethods =
  (host: Pick<Host, "db" | "settings" | "complete"> & { readonly folders: Access }): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const cwdOf = () =>
        Effect.flatMap(
          read(params, (p) => d.required(p, "cwd", d.string)),
          (cwd) => workerFolder(host.folders, cwd),
        );
      const strip = host.settings.current.disable_agent_attribution;
      switch (method) {
        case "git.status":
          return yield* failed(status(yield* cwdOf()));
        case "git.push":
          return yield* failed(push(yield* cwdOf()));
        case "git.pull":
          return yield* failed(pull(yield* cwdOf()));
        case "git.diff": {
          const p = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            path: d.maybe(p, "path", d.string),
            staged: d.optional(p, "staged", d.boolean, false),
            review: d.optional(p, "review", d.boolean, false),
          }));
          const only = yield* checkDiffPath(p.path, p.review);
          return yield* failed(diffFiles({ ...p, only, cwd: yield* workerFolder(host.folders, p.cwd) }));
        }
        case "git.checkpointDiff":
        case "git.checkpointFiles": {
          const p = yield* read(params, (p) => ({
            id: d.required(p, "threadId", d.string),
            ordinal: d.required(p, "ordinal", d.u32),
          }));
          const thread = host.db.thread(p.id);
          if (thread === null) return yield* notFound("thread");
          const cwd = yield* workerFolder(host.folders, thread.cwd);
          // A turn's changes run from its checkpoint to the next one, so both have to be of this repository.
          const made = host.db.checkpoints(p.id);
          const from = made.findIndex((checkpoint) => checkpoint.ordinal === p.ordinal);
          for (const { ordinal } of from < 0 ? [] : made.slice(from, from + 2)) {
            const taken = host.db.checkpointRepo(p.id, ordinal);
            if (taken !== null && !samePlace(taken, thread.cwd)) {
              return yield* refuse("failed", `This checkpoint was made in ${taken}, and the session now works in ${thread.cwd}.`);
            }
          }
          if (method === "git.checkpointDiff") return yield* failed(checkpointDiff(cwd, host.db.checkpoints(p.id), p.ordinal));
          return yield* failed(checkpointFiles(cwd, host.db.checkpoints(p.id), p.ordinal));
        }
        case "git.generateMessage": {
          const p = yield* read(params, (p) => ({ cwd: d.required(p, "cwd", d.string), paths: d.maybe(p, "paths", strings) }));
          const paths = yield* relatives(p.paths);
          const cwd = yield* workerFolder(host.folders, p.cwd);
          const model = host.settings.current.text_generation_model;
          return yield* generateMessage({
            cwd,
            paths,
            stripCredits: strip,
            complete: model === null ? null : (system, prompt) => failed(host.complete(model, system, prompt, 45_000)),
          });
        }
        case "git.commit": {
          const p = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            message: d.required(p, "message", d.string),
            push: d.required(p, "push", d.boolean),
            paths: d.maybe(p, "paths", strings),
            reviewed: d.maybe(p, "reviewed", d.array(fileDiff)),
          }));
          const request = yield* prepareCommit(p, strip);
          return yield* commit(yield* workerFolder(host.folders, p.cwd), request, p.push);
        }
        case "git.putFile": {
          const p = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            path: d.required(p, "path", d.string),
            expected: d.maybe(p, "expected", d.string),
            text: d.maybe(p, "text", d.string),
          }));
          const path = yield* relative(p.path);
          const cwd = yield* workerFolder(host.folders, p.cwd);
          yield* putFile(host.folders, yield* failed(root(cwd)), path, p.expected, p.text);
          return null;
        }
        case "git.createPr": {
          const p = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            title: d.required(p, "title", d.string),
            body: d.required(p, "body", d.string),
            draft: d.optional(p, "draft", d.boolean, false),
            threadId: d.maybe(p, "threadId", d.string),
          }));
          const title = yield* checkTitle(p.title);
          const cwd = yield* workerFolder(host.folders, p.cwd);
          const url = yield* failed(createPr({ ...p, cwd, title, stripCredits: strip }));
          if (p.threadId !== null && host.db.thread(p.threadId) !== null)
            host.db.updateThreadMeta(p.threadId, (meta) => {
              meta["pullRequestUrl"] = url;
            });
          return url;
        }
        case "git.branches": {
          const result = yield* failed(branches(yield* failed(root(yield* cwdOf()))));
          return { current: result.current, local: result.local };
        }
        case "git.switch": {
          const p = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            branch: d.required(p, "branch", d.string),
            create: d.required(p, "create", d.boolean),
          }));
          const branch = yield* checkSwitchName(p.branch);
          return yield* failed(switchTo(yield* workerFolder(host.folders, p.cwd), branch, p.create));
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
