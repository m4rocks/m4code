import { resolve } from "node:path";

import { Effect } from "effect";

import type { WorktreeBase } from "@/protocol/WorktreeBase";

import { refuse } from "../base/errors.ts";
import type { Host } from "../host.ts";
import * as d from "../store/decode.ts";
import type { WorktreeService } from "../threads/worktrees.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

export const worktreeMethods =
  (host: { readonly folders: Pick<Host["folders"], "allows"> }, trees: WorktreeService): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const guard = (raw: string) => {
        const path = resolve(raw);
        return host.folders.allows(path)
          ? Effect.succeed(path)
          : refuse("forbidden", `${path} is outside the folders this host may work in.`);
      };
      switch (method) {
        case "worktrees.list":
          return yield* trees.list(yield* guard(yield* read(params, (p) => d.required(p, "cwd", d.string))));
        case "worktrees.stored":
          return yield* trees.stored;
        case "worktrees.inspect":
        case "worktrees.remove":
        case "worktrees.deleteUnlisted": {
          const p = yield* read(params, (p) => ({
            folder: d.required(p, "folder", d.string),
            main: d.maybe(p, "mainCheckout", d.string),
            discard: method === "worktrees.remove" ? d.optional(p, "discard", d.boolean, false) : false,
          }));
          const folder = yield* guard(p.folder);
          if (p.main !== null && method !== "worktrees.deleteUnlisted") yield* guard(p.main);
          if (method === "worktrees.inspect") return yield* trees.inspect(folder, p.main);
          if (method === "worktrees.remove") return yield* trees.remove(folder, p.main, p.discard);
          return yield* trees.deleteUnlisted(folder);
        }
        case "worktrees.switch": {
          const p = yield* read(params, (p) => ({
            id: d.required(p, "threadId", d.string),
            wanted: d.optional(p, "worktree", d.string, ""),
            base: d.optional(p, "base", d.variant<WorktreeBase>(["main", "current"]), "main"),
            force: d.optional(p, "force", d.boolean, false),
          }));
          return yield* trees.switch(p.id, p.wanted, p.base, p.force);
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
