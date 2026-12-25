import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { Effect, type Semaphore } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import type { SkillsUpdateResult } from "@/protocol/SkillsUpdateResult";

import { refuse, type RpcError } from "../base/errors.ts";
import type { Host } from "../host.ts";
import * as registry from "../skills/registry.ts";
import * as skills from "../skills/skills.ts";
import * as d from "../store/decode.ts";
import { enabledHarnessesList, type InstalledSkill, type SkillsConfig } from "../store/settings.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

export interface SkillHost {
  readonly data: string;
  readonly settings: Pick<Host["settings"], "current" | "set">;
  readonly db: { readonly projects: () => readonly { readonly id: string; readonly path: string }[] };
  readonly peers: Host["peers"];
  readonly fork: Host["fork"];
}

export interface SkillNeeds {
  readonly home: () => string | null;
  readonly targets: readonly skills.SkillTarget[];
  /** The same lock linked-device skill application holds around its changes. */
  readonly lock: Semaphore.Semaphore;
  readonly recordUpsert: (skill: InstalledSkill, enabled: boolean) => void;
  readonly recordRemove: (name: string) => void;
  readonly http?: registry.RegistryHttp;
}

export interface SkillMethods {
  readonly area: Area;
  readonly syncSkills: Host["syncSkills"];
  /** Caller already holds `needs.lock`; for linked-device application without reacquiring it. */
  readonly syncLocked: (extra: Harness | null) => Effect.Effect<void>;
}

const failed = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, RpcError> =>
  effect.pipe(Effect.mapError((error) => refuse("failed", error.message)));
const catalogEntry: d.Decoder<SkillCatalogEntry> = (raw) => {
  const p = d.object(raw);
  return {
    source: d.required(p, "source", d.string),
    skillId: d.required(p, "skillId", d.string),
    name: d.required(p, "name", d.string),
    installs: d.required(p, "installs", d.u64),
    isOfficial: d.required(p, "isOfficial", d.boolean),
  };
};

function directory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function createSkillMethods(host: SkillHost, needs: SkillNeeds): SkillMethods {
  const root = join(host.data, "skills");
  const projectId = (id: string | null): string | null =>
    id !== null && id !== "" && host.db.projects().some((p) => p.id === id) ? id : null;
  const info = (skill: InstalledSkill, config: SkillsConfig, scoped: string | null): SkillInfo => {
    let description = skill.description;
    try {
      description = skills.parseFrontmatter(readFileSync(join(root, skill.name, "SKILL.md"), "utf8"))[1] ?? description;
    } catch {
      /* The install's recorded description is the fallback. */
    }
    const globalEnabled = skills.isGlobal(config, skill.name);
    return {
      name: skill.name,
      source: skill.source,
      skillId: skill.skill_id,
      description,
      path: join(root, skill.name),
      enabled: scoped === null ? globalEnabled : skills.isProject(config, scoped, skill.name),
      globalEnabled,
    };
  };
  const syncLocked = (extra: Harness | null): Effect.Effect<void> =>
    Effect.gen(function* () {
      const home = needs.home();
      if (home === null) return;
      const settings = host.settings.current;
      const active = skills.activeHarnesses(
        needs.targets,
        enabledHarnessesList(settings),
        settings.harness,
        settings.custom_subagents,
        home,
        extra,
      );
      const errors = yield* skills.syncAll(
        needs.targets,
        root,
        home,
        active,
        structuredClone(settings.skills),
        host.db.projects().map((p) => [p.id, p.path] as const),
      );
      for (const error of errors) yield* Effect.logWarning("could not sync skills", { error });
    });
  const save = (config: SkillsConfig): Effect.Effect<void, RpcError> =>
    Effect.gen(function* () {
      const error = host.settings.set([["skills", config]], true);
      if (error !== null) return yield* refuse("failed", error.message);
      yield* syncLocked(null);
    });
  const installResult = (installed: readonly InstalledSkill[], scoped: string | null): Effect.Effect<SkillInfo[], RpcError> =>
    Effect.gen(function* () {
      const config = structuredClone(host.settings.current.skills);
      for (const skill of installed) {
        skills.upsertSkill(config, skill);
        if (scoped === null) skills.setGlobalSkill(config, skill.name, true);
        else skills.setProjectSkill(config, scoped, skill.name, true);
        needs.recordUpsert(skill, skills.isGlobal(config, skill.name));
      }
      yield* save(config);
      host.peers.schedulePush();
      return installed.map((skill) => info(skill, config, scoped));
    });
  const area: Area = (_client, method, params) =>
    Effect.gen(function* () {
      switch (method) {
        case "skills.list": {
          const scoped = projectId(yield* read(params ?? {}, (p) => d.maybe(p, "projectId", d.string)));
          const config = host.settings.current.skills;
          return config.installed.map((skill) => info(skill, config, scoped)).sort((a, b) => skills.compareLex(a.name, b.name));
        }
        case "skills.repo": {
          const id = yield* read(params, (p) => d.required(p, "projectId", d.string));
          const project = host.db.projects().find((p) => p.id === id);
          if (project === undefined) return yield* refuse("not_found", "Project not found.");
          return yield* skills.repoSkills(needs.targets, root, project.path);
        }
        case "skills.catalog": {
          const query = (yield* read(params ?? {}, (p) => d.maybe(p, "query", d.string)))?.trim() ?? "";
          return yield* failed(query === "" ? registry.popular(needs.http) : registry.search(query, needs.http));
        }
        case "skills.toggle": {
          const asked = yield* read(params, (p) => ({
            name: d.required(p, "name", d.string),
            enabled: d.required(p, "enabled", d.boolean),
            project: d.maybe(p, "projectId", d.string),
          }));
          return yield* needs.lock.withPermit(
            Effect.gen(function* () {
              const config = structuredClone(host.settings.current.skills);
              const skill = config.installed.find((skill) => skill.name === asked.name);
              if (skill === undefined) return yield* refuse("not_found", `There is no skill called ${asked.name}.`);
              if (asked.project !== null && asked.project !== "") {
                if (projectId(asked.project) === null) return yield* refuse("not_found", "Project not found.");
                skills.setProjectSkill(config, asked.project, asked.name, asked.enabled);
              } else {
                skills.setGlobalSkill(config, asked.name, asked.enabled);
                needs.recordUpsert(skill, asked.enabled);
              }
              yield* save(config);
              host.peers.schedulePush();
              return null;
            }),
          );
        }
        case "skills.install": {
          const asked = yield* read(params, (p) => ({
            entry: d.required(p, "entry", catalogEntry),
            project: d.maybe(p, "projectId", d.string),
          }));
          return yield* needs.lock.withPermit(
            Effect.gen(function* () {
              const status = skills.catalogStatus(host.settings.current.skills.installed, asked.entry);
              if (status.kind === "installed") return yield* refuse("bad_request", "This skill is already installed.");
              if (status.kind === "nameInUse")
                return yield* refuse("bad_request", `A skill with this name is already installed from ${status.owner}.`);
              const installed = yield* failed(registry.installFromGithub(root, asked.entry, needs.http));
              return (yield* installResult([installed], projectId(asked.project)))[0]!;
            }),
          );
        }
        case "skills.installRepo": {
          const asked = yield* read(params, (p) => ({
            source: d.required(p, "source", d.string),
            project: d.maybe(p, "projectId", d.string),
          }));
          return yield* needs.lock.withPermit(
            Effect.gen(function* () {
              const installed = yield* failed(
                registry.installRepoFromGithub(root, asked.source, host.settings.current.skills.installed, needs.http),
              );
              return yield* installResult(installed, projectId(asked.project));
            }),
          );
        }
        case "skills.update": {
          const names = yield* read(params, (p) => d.required(p, "names", d.array(d.string)));
          return yield* needs.lock.withPermit(
            Effect.gen(function* () {
              const entries = host.settings.current.skills.installed.filter((skill) => names.includes(skill.name));
              if (entries.length === 0) return { updated: 0, failures: [] } satisfies SkillsUpdateResult;
              const results: { name: string; skill: InstalledSkill | null; error: string | null }[] = [];
              for (const skill of entries) {
                const result = yield* registry
                  .installFromGithub(root, skills.catalogEntryOf(skill), needs.http)
                  .pipe(Effect.result);
                results.push({
                  name: skill.name,
                  skill: result._tag === "Success" ? result.success : null,
                  error: result._tag === "Failure" ? result.failure.message : null,
                });
              }
              const config = structuredClone(host.settings.current.skills);
              let updated = 0;
              const failures: string[] = [];
              for (const result of results) {
                if (result.skill !== null && skills.isInstalled(config, result.skill.name)) {
                  const global = skills.isGlobal(config, result.skill.name);
                  skills.upsertSkill(config, result.skill);
                  needs.recordUpsert(result.skill, global);
                  updated++;
                } else if (result.error !== null) failures.push(`${result.name}: ${result.error}`);
              }
              if (updated > 0) {
                yield* save(config);
                host.peers.schedulePush();
              }
              return { updated, failures } satisfies SkillsUpdateResult;
            }),
          );
        }
        case "skills.uninstall": {
          const name = yield* read(params, (p) => d.required(p, "name", d.string));
          return yield* needs.lock.withPermit(
            Effect.gen(function* () {
              const config = structuredClone(host.settings.current.skills);
              if (!skills.removeSkill(config, name)) return yield* refuse("not_found", `There is no skill called ${name}.`);
              needs.recordRemove(name);
              const error = host.settings.set([["skills", config]], true);
              if (error !== null) return yield* refuse("failed", error.message);
              host.peers.schedulePush();
              const home = needs.home();
              if (home === null)
                return yield* refuse("failed", "Removed from settings, but cleanup failed: home directory not found");
              yield* skills
                .uninstall(
                  needs.targets,
                  root,
                  home,
                  name,
                  host.db.projects().map((p) => p.path),
                )
                .pipe(
                  Effect.mapError((error) => refuse("failed", `Removed from settings, but cleanup failed: ${error.message}`)),
                );
              return null;
            }),
          );
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
  return {
    area,
    syncLocked,
    syncSkills: (extra) => {
      const config = host.settings.current.skills;
      if (
        config.installed.length === 0 &&
        config.global_enabled.length === 0 &&
        Object.keys(config.project_enabled).length === 0 &&
        !host.db.projects().some((p) => directory(join(p.path, ".agents/skills")))
      )
        return;
      host.fork(needs.lock.withPermit(syncLocked(extra)));
    },
  };
}
