import { realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { Effect, Queue, type Scope } from "effect";

import type { Event } from "@/protocol/Event";

import { invalidateListing } from "../files.ts";
import { discover } from "../git/repository.ts";
import { byBytes } from "../git/order.ts";
import { pathKey } from "../platform/paths.ts";
import { type IgnoreRules, ignoreRules } from "./ignore.ts";

export const eventPaths = (paths: ReadonlySet<string>): string[] => (paths.size > 200 ? [] : [...paths].sort(byBytes));

const FAST_IGNORED_SEGMENTS: ReadonlySet<string> = new Set([".git", "node_modules", "target", ".next", "dist"]);

function hasFastIgnoredSegment(relName: string): boolean {
  for (const part of relName.split(/[\\/]/)) {
    if (FAST_IGNORED_SEGMENTS.has(part)) return true;
  }
  return false;
}

/** Git judges one whole batch, rather than starting a process for each notification. */
export const collectPaths = (
  root: string,
  paths: readonly string[],
  rulesCache?: Map<string, IgnoreRules>,
): Effect.Effect<string[]> =>
  Effect.promise(async () => {
    let real: string;
    try {
      real = realpathSync.native(root);
    } catch {
      real = root;
    }
    const kept = paths.flatMap((path) => {
      let rel = relative(real, path);
      if (rel.startsWith("..") || isAbsolute(rel)) rel = relative(root, path);
      if (
        rel === "" ||
        rel === ".." ||
        rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
        isAbsolute(rel) ||
        rel.split(/[\\/]/).includes(".git")
      )
        return [];
      return [{ path, rel: rel.replaceAll("\\", "/") }];
    });
    if (kept.length === 0) return [];
    const workdir = discover(real)?.workdir;
    if (workdir === undefined || workdir === null) return [...new Set(kept.map((p) => p.rel))].sort(byBytes);
    const cached = rulesCache?.get(workdir);
    const rules = cached ?? ignoreRules(workdir);
    if (rulesCache !== undefined && cached === undefined) rulesCache.set(workdir, rules);
    try {
      const hidden = await rules.hidden(kept.map((p) => p.path));
      return [...new Set(kept.filter((_, n) => !hidden[n]).map((p) => p.rel))].sort(byBytes);
    } finally {
      if (rulesCache === undefined) await rules.close();
    }
  });

interface Watched {
  readonly root: string;
  readonly watcher: FSWatcher;
  readonly paths: Set<string>;
  whole: boolean;
}
export interface WatchNeeds {
  readonly roots: () => readonly string[];
  readonly publish: (event: Extract<Event, { type: "filesChanged" }>) => void;
}

/** Every OS handle and debounce/rewatch fiber belongs to the host scope. */
export const startWatching = (needs: WatchNeeds): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const watched = new Map<string, Watched>();
    const rulesCache = new Map<string, IgnoreRules>();
    const wake = yield* Queue.sliding<void>(1);
    const refresh = Effect.sync(() => {
      const roots = needs.roots().filter((root) => {
        try {
          return statSync(root).isDirectory();
        } catch {
          return false;
        }
      });
      for (const [key, w] of watched)
        if (!roots.some((r) => pathKey(r) === key)) {
          w.watcher.close();
          watched.delete(key);
        }
      for (const root of roots) {
        const key = pathKey(root);
        if (watched.has(key)) continue;
        try {
          const watcher = watch(root, { recursive: true }, (_kind, name) => {
            const w = watched.get(key);
            if (w === undefined) return;
            if (name !== null && hasFastIgnoredSegment(name.toString())) return;
            if (name === null || w.paths.size >= 4096) {
              w.whole = true;
              w.paths.clear();
            } else if (!w.whole) w.paths.add(join(root, name.toString()));
            Queue.offerUnsafe(wake, undefined);
          });
          watcher.on("error", () => {
            watcher.close();
            watched.delete(key);
          });
          watched.set(key, { root, watcher, paths: new Set(), whole: false });
        } catch {
          /* A root that vanished is retried at the next rewatch. */
        }
      }
    });
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const w of watched.values()) w.watcher.close();
        watched.clear();
        await Promise.all([...rulesCache.values()].map((rules) => rules.close()));
        rulesCache.clear();
      }),
    );
    yield* refresh;
    yield* Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(10_000);
        yield* refresh;
      }
    }).pipe(Effect.forkScoped);
    yield* Effect.gen(function* () {
      for (;;) {
        yield* Queue.take(wake);
        yield* Effect.sleep(250);
        for (const w of [...watched.values()].sort((a, b) => byBytes(a.root, b.root))) {
          const paths = [...w.paths];
          const whole = w.whole;
          w.paths.clear();
          w.whole = false;
          if (whole) {
            invalidateListing(w.root);
            needs.publish({ type: "filesChanged", root: w.root, paths: [] });
          } else if (paths.length > 0) {
            const found = yield* collectPaths(w.root, paths, rulesCache);
            if (found.length > 0) {
              invalidateListing(w.root);
              needs.publish({ type: "filesChanged", root: w.root, paths: eventPaths(new Set(found)) });
            }
          }
        }
      }
    }).pipe(Effect.forkScoped);
  });
