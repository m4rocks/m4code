/**
 * `architecture.*`: the project's named components. A model (Settings → Sessions → Architecture model) proposes them from
 * an outline of the scan; the scan decides which files each one owns and which imports connect them. Maps are stored per
 * repository, so every worktree of it shares one. Agents read the same map through `architecture_map` and
 * `architecture_lookup`.
 */
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { Effect } from "effect";

import type { Architecture as ArchitectureMap } from "@/protocol/Architecture";
import type { ArchitectureJob } from "@/protocol/ArchitectureJob";

import { type Failure, failure, messageOf, refuse, type RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { firstChars } from "../base/text.ts";
import { scanThrottled } from "../files/architecture.ts";
import { guarded } from "../files/access.ts";
import * as tree from "../files/components.ts";
import { prompt, SYSTEM } from "../files/digest.ts";
import { mainCheckoutOf } from "../git/info.ts";
import type { Host } from "../host.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import type { Area } from "../rpc/dispatch.ts";
import { read } from "../rpc/params.ts";
import * as d from "../store/decode.ts";
import type { TextGenerationModel } from "../store/settings.ts";
import { lookup, outline } from "./outline.ts";

const MODEL_TIMEOUT_MS = 240_000;

export interface Architecture {
  /** `architecture.*`. */
  readonly methods: Area;
  /** `architecture_map` and `architecture_lookup` for an agent in session `asking`: the map of its own project. */
  readonly tool: (asking: string, name: string, args: unknown) => Effect.Effect<string, Failure>;
  /** Whether the project containing `folder` has a saved map. */
  readonly hasMap: (folder: string) => Effect.Effect<boolean>;
  /** Adds the stored components, resolved against this scan, to a `files.architecture` reply. */
  readonly attach: (root: string, scan: ArchitectureMap) => ArchitectureMap;
}

export function createArchitecture(host: Host): Architecture {
  /** The mapping running for each project. One per project: a second click waits for the first. */
  const running = new Map<string, string | null>();

  /** The repository's main checkout, so its worktrees share a map; the folder itself outside git. */
  const projectOf = (root: string): string => pathKey(mainCheckoutOf(root) ?? root);
  const load = (project: string): tree.Stored => tree.decodeStored(host.db.setting("architecture", project));

  /** Read, change and write a stored map in one go; nothing is written when the change is refused. */
  const change = (project: string, edit: (stored: tree.Stored) => tree.Changed<tree.Stored>): Effect.Effect<void, Failure> =>
    Effect.suspend(() => {
      const next = edit(load(project));
      if ("error" in next) return Effect.fail(failure(next.error));
      host.db.setSetting("architecture", project, next.value);
      return Effect.void;
    });

  const map = (root: string, project: string, scope: string | null, model: TextGenerationModel) =>
    Effect.gen(function* () {
      const readme = yield* Effect.promise(() => readFile(join(root, "README.md"), "utf8").catch(() => null));
      const scan = yield* scanThrottled(root);
      if (scan.files.length === 0) return yield* failure("No supported source files to map.");
      const stored = load(project);
      const resolved = tree.resolve(stored, scan.files);
      const scopeIndex = scope === null ? null : tree.indexOf(resolved, scope);
      if (scope !== null && scopeIndex === null) return yield* failure("That component is no longer in the map.");
      const level = stored.components.filter((node) => node.parent === scope);
      const request = prompt({
        project: basename(root) || "project",
        readme: scope === null && readme !== null ? firstChars(readme, 2_000) : null,
        scan,
        resolved,
        scope: scopeIndex,
        existing: level.filter((node) => !node.pinned),
        pinned: level.filter((node) => node.pinned),
      });
      const reply = yield* host.complete(model, SYSTEM, request, MODEL_TIMEOUT_MS);
      // Applied to the map as it is now, so a rename or move made while the model worked is kept.
      yield* change(project, (latest) => tree.apply(latest, scan.files, scope, reply));
    });

  const derive = (root: string, project: string, component: string | null): Effect.Effect<void, RpcError> =>
    Effect.gen(function* () {
      const model = host.settings.current.architecture_model;
      if (model === null) return yield* refuse("failed", "Choose an architecture model in Settings → Sessions first.");
      if (component !== null && !load(project).components.some((node) => node.id === component)) {
        return yield* refuse("not_found", "That component is no longer in the map.");
      }
      if (running.has(project)) return yield* refuse("conflict", "This project is already being mapped.");
      running.set(project, component);
      const tell = (job: ArchitectureJob) => host.events.publish({ type: "architecture", project, job });
      tell({ state: "running", component });
      host.fork(
        map(root, project, component, model).pipe(
          Effect.match({
            onSuccess: (): ArchitectureJob => ({ state: "finished", component }),
            onFailure: (error): ArchitectureJob => ({ state: "failed", component, message: error.message }),
          }),
          Effect.tap((job) => Effect.sync(() => (running.delete(project), tell(job)))),
          // A mapping that breaks or is cut off still frees its project.
          Effect.ensuring(Effect.sync(() => void running.delete(project))),
        ),
      );
    });

  /** Writes the map where the project can keep it, never through a link that leads out of the project. */
  const exportMap = (root: string, project: string) =>
    Effect.gen(function* () {
      const stored = load(project);
      const scan = yield* scanThrottled(root);
      const written = `${JSON.stringify(outline(scan, tree.resolve(stored, scan.files), null, true), null, 2)}\n`;
      yield* Effect.tryPromise({
        try: async () => {
          const folder = join(root, ".m4code");
          await mkdir(folder, { recursive: true });
          const file = join(folder, "architecture.json");
          if (
            !isSameOrUnder(realpathSync.native(folder), realpathSync.native(root)) ||
            lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
          ) {
            throw new Error(".m4code leads out of the project.");
          }
          await writeFile(file, written);
        },
        catch: (error) => failure(`Could not write the map: ${messageOf(error)}`),
      });
      return { path: ".m4code/architecture.json" };
    });

  const methods: Area = (_client, method, params) =>
    Effect.gen(function* () {
      if (!["architecture.derive", "architecture.rename", "architecture.assign", "architecture.export"].includes(method)) {
        return yield* refuse("unsupported", `${method} is not available yet.`);
      }
      const asked = yield* read(params, (p) => ({
        root: d.required(p, "root", d.string),
        component: d.maybe(p, "component", d.string),
        name: d.maybe(p, "name", d.string),
        path: d.maybe(p, "path", d.string),
      }));
      const root = yield* guarded(host.folders, asked.root);
      const project = projectOf(root);
      const failed = <A>(work: Effect.Effect<A, Failure>) => Effect.mapError(work, (error) => refuse("failed", error.message));
      const { component, name, path } = asked;
      switch (method) {
        case "architecture.derive":
          yield* derive(root, project, component);
          return null;
        case "architecture.rename":
          if (component === null || name === null) return yield* refuse("bad_request", "Name a component and its new name.");
          yield* failed(change(project, (stored) => tree.rename(stored, component, name)));
          return null;
        case "architecture.assign": {
          if (component === null || path === null) return yield* refuse("bad_request", "Name a component and a path.");
          const scan = yield* failed(scanThrottled(root));
          yield* failed(change(project, (stored) => tree.assign(stored, scan.files, path, component)));
          return null;
        }
        default:
          return yield* failed(exportMap(root, project));
      }
    });

  const tool: Architecture["tool"] = (asking, toolName, args) =>
    Effect.gen(function* () {
      const thread = host.db.thread(asking);
      if (thread === null) return yield* failure("m4code doesn't know this session.");
      const root = yield* guarded(host.folders, thread.cwd).pipe(Effect.mapError((error) => failure(error.message)));
      const stored = load(projectOf(root));
      if (stored.components.length === 0) {
        return yield* failure("This project has no architecture map yet. The user can map it in m4code's Architecture pane.");
      }
      const scan = yield* scanThrottled(root);
      const resolved = tree.resolve(stored, scan.files);
      let value: unknown;
      if (toolName === "architecture_map") {
        const id = text(at(args, "component")) || null;
        const only = id === null ? null : tree.indexOf(resolved, id);
        if (id !== null && only === null) return yield* failure(`No component ${id}. architecture_map lists the ids.`);
        value = outline(scan, resolved, only, only !== null);
      } else if (toolName === "architecture_lookup") {
        const asked = (text(at(args, "path")) ?? "")
          .trim()
          .replace(/^(\.\/)+/, "")
          .replaceAll("\\", "/");
        if (asked === "") return yield* failure("Give a path relative to the project root.");
        const found = lookup(scan, resolved, asked);
        if (found === null) return yield* failure(`${asked} is not a scanned source file or folder.`);
        value = found;
      } else return yield* failure(`m4code has no answer for ${toolName}.`);
      return JSON.stringify(value, null, 2);
    });

  return {
    methods,
    tool,
    hasMap: (folder) =>
      guarded(host.folders, folder).pipe(
        Effect.match({ onFailure: () => false, onSuccess: (root) => load(projectOf(root)).components.length > 0 }),
      ),
    attach: (root, scan) => {
      const project = projectOf(root);
      const resolved = tree.resolve(load(project), scan.files);
      const job = running.has(project) ? ({ state: "running", component: running.get(project) ?? null } as const) : null;
      return { ...scan, components: [...resolved.components], owners: [...resolved.owners], project, job };
    },
  };
}
