import { Effect } from "effect";

import type { Architecture } from "../architecture/architecture.ts";
import { refuse } from "../base/errors.ts";
import { type Access, guarded } from "../files/access.ts";
import { scanThrottled } from "../files/architecture.ts";
import { browse, copyInto, createEntry, deleteEntry, listFolder, readFile, renameEntry, writeText } from "../files/entries.ts";
import { searchFiles, searchSymbols } from "../files/search.ts";
import * as d from "../store/decode.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

export interface FileNeeds {
  readonly home: () => string;
  /** Adds the project's stored components to a `files.architecture` answer. */
  readonly attach?: Architecture["attach"];
}

export const fileMethods =
  (access: Access, needs: FileNeeds): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      switch (method) {
        case "fs.browse":
          return yield* browse(access, yield* read(params ?? {}, (p) => d.maybe(p, "path", d.string)), needs.home());
        case "files.list": {
          const p = yield* read(params, (p) => ({ root: d.required(p, "root", d.string), path: d.maybe(p, "path", d.string) }));
          return yield* listFolder(access, p.root, p.path);
        }
        case "files.read":
          return yield* readFile(yield* guarded(access, yield* read(params, (p) => d.required(p, "path", d.string))));
        case "files.write": {
          const p = yield* read(params, (p) => ({
            path: d.required(p, "path", d.string),
            text: d.required(p, "text", d.string),
            expected: d.maybe(p, "expected", d.string),
            absent: d.optional(p, "absent", d.boolean, false),
          }));
          yield* writeText(access, p);
          return null;
        }
        case "files.create": {
          const p = yield* read(params, (p) => ({
            path: d.required(p, "path", d.string),
            dir: d.optional(p, "dir", d.boolean, false),
          }));
          yield* createEntry(access, p.path, p.dir);
          return null;
        }
        case "files.rename": {
          const p = yield* read(params, (p) => ({ from: d.required(p, "from", d.string), to: d.required(p, "to", d.string) }));
          yield* renameEntry(access, p.from, p.to);
          return null;
        }
        case "files.copy": {
          const p = yield* read(params, (p) => ({
            from: d.required(p, "from", d.string),
            into: d.required(p, "into", d.string),
          }));
          return yield* copyInto(access, p.from, p.into);
        }
        case "files.delete":
          yield* deleteEntry(access, yield* read(params, (p) => d.required(p, "path", d.string)));
          return null;
        case "files.search":
        case "files.symbols": {
          const p = yield* read(params, (p) => ({
            root: d.required(p, "root", d.string),
            query: d.required(p, "query", d.string),
            limit: d.maybe(p, "limit", d.u64),
          }));
          const root = yield* guarded(access, p.root);
          if (method === "files.search")
            return yield* searchFiles({ ...p, root }).pipe(Effect.mapError((e) => refuse("failed", e.message)));
          return yield* searchSymbols({ ...p, root }).pipe(Effect.mapError((e) => refuse("failed", e.message)));
        }
        case "files.architecture": {
          const root = yield* guarded(access, yield* read(params, (p) => d.required(p, "root", d.string)));
          const map = yield* scanThrottled(root).pipe(Effect.mapError((e) => refuse("failed", e.message)));
          return needs.attach?.(root, map) ?? map;
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
