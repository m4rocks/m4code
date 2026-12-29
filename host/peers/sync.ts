import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { Effect, type Semaphore } from "effect";

import { at } from "../base/json.ts";
import { devicesOf } from "../core/devices.ts";
import { writeAtomic } from "../datadir.ts";
import type { Host } from "../host.ts";
import type { Observations } from "../insight/observations.ts";
import * as skills from "../skills/skills.ts";
import * as registry from "../skills/registry.ts";
import * as d from "../store/decode.ts";
import { defaultSettings, type InstalledSkill } from "../store/settings.ts";
import { createNetwork, type Network } from "./network.ts";
import { clampTimestamp, hardware, newer, settingEntry, skillEntry, type SettingEntry, type SkillEntry, type SyncPayload } from "./wire.ts";

export const SHARED_SETTINGS = [
  "client.theme",
  "client.favoriteModels",
  "client.intelligence",
  "usage_display",
  "harness",
  "new_session.model",
  "new_session.effort",
  "new_session.permission_mode",
  "text_generation_model",
  "architecture_model",
  "auto_compact",
  "idle_compact",
  "auto_compact_k",
  "follow_up",
  "limit_policy",
  "disable_agent_attribution",
  "notify_finished",
  "notify_needs_you",
  "notify_failed",
  "notify_limited",
  "notify_model_on_limit",
  "close_nudge_models",
  "remove_merged_worktrees",
  "auto_close_github",
  "scale",
  "chrome_default",
] as const;
/** How many of its sessions a host hands its peers: the most recent ones a sidebar shows, not its whole history. */
const SHARED_THREADS = 100;
export const isSharedSetting = (path: string): boolean => (SHARED_SETTINGS as readonly string[]).includes(path);
export interface SyncNeeds {
  readonly lock: Semaphore.Semaphore;
  readonly targets: readonly skills.SkillTarget[];
  readonly home: () => string | null;
  readonly syncSkills: Host["syncSkills"];
  readonly observations?: Pick<Observations, "changed" | "addFromPeer">;
  readonly now?: () => number;
  readonly http?: registry.RegistryHttp;
  /** The shared member list; made here when a caller only needs the sync half. */
  readonly network?: Network;
}
export function createSharedSync(host: Host, needs: SyncNeeds) {
  const now = needs.now ?? Date.now;
  const network = needs.network ?? createNetwork({ db: host.db, environmentId: host.environmentId, now });
  const root = join(host.data, "skills");
  const row = <A>(scope: string, key: string, decoder: d.Decoder<A>) => d.attempt(decoder, host.db.setting(scope, key));
  const after = (before: number | undefined) => Math.max(now(), Math.min(Number.MAX_SAFE_INTEGER, (before ?? 0) + 1));
  const markdown = (name: string): string | null => {
    try {
      const bytes = readFileSync(join(root, name, "SKILL.md"));
      return bytes.length <= 256 * 1024 ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : null;
    } catch {
      return null;
    }
  };
  const recordChange = (path: string, value: unknown): void => {
    if (!isSharedSetting(path)) return;
    const old = row("sync", path, settingEntry);
    host.db.setSetting("sync", path, { value, updatedAt: after(old?.updatedAt), origin: host.environmentId });
  };
  const recordUpsert = (skill: InstalledSkill, globalEnabled: boolean): void => {
    const old = row("skills_sync", skill.name, skillEntry);
    host.db.setSetting("skills_sync", skill.name, {
      name: skill.name,
      source: skill.source,
      skillId: skill.skill_id,
      description: skill.description,
      globalEnabled,
      deleted: false,
      updatedAt: after(old?.updatedAt),
      origin: host.environmentId,
      skillMd: markdown(skill.name),
    } satisfies SkillEntry);
  };
  const recordRemove = (name: string): void => {
    const old = row("skills_sync", name, skillEntry);
    host.db.setSetting("skills_sync", name, {
      name,
      source: old?.source ?? "",
      skillId: old?.skillId ?? name,
      description: "",
      globalEnabled: false,
      deleted: true,
      updatedAt: after(old?.updatedAt),
      origin: host.environmentId,
      skillMd: null,
    } satisfies SkillEntry);
  };
  /** `trimmed` is for a controlled peer: only what it may have, never sessions, peers, devices or observations. */
  const build = (trimmed = false): SyncPayload => {
    const settings = new Map<string, SettingEntry>();
    for (const [path, raw] of host.db.settingsInScope("sync")) {
      const value = d.attempt(settingEntry, raw);
      if (value !== null && isSharedSetting(path)) settings.set(path, value);
    }
    const defaults = defaultSettings();
    for (const path of SHARED_SETTINGS) {
      if (settings.has(path)) continue;
      const current = at(host.settings.value, ...path.split("."));
      const before = at(defaults, ...path.split("."));
      if (current != null && !isDeepStrictEqual(current, before))
        settings.set(path, { value: current, updatedAt: 1, origin: host.environmentId });
    }
    const syncedSkills: Record<string, SkillEntry> = Object.fromEntries(
      host.db.settingsInScope("skills_sync").flatMap(([name, raw]) => {
        const value = d.attempt(skillEntry, raw);
        return value === null ? [] : [[name, value]];
      }),
    );
    const threads = host.db
      .recentThreads(SHARED_THREADS)
      .map((stored) => host.live.decorate(stored))
      .map(({ currentStep: _step, limitResetsAt: _reset, titlePending: _pending, ...t }) => ({
        ...t,
        resumes: false,
        context: null,
        tokens: 0,
        costUsd: null,
      }));
    const devices = trimmed ? [] : devicesOf(host, null);
    return {
      protocolVersion: 2,
      observations: trimmed ? [] : (needs.observations?.changed(2000) ?? []),
      fromEnvironmentId: host.environmentId,
      fromHostName: host.hostName,
      fromAddress: host.network.address(),
      fromMachine: hardware(host.machine),
      ...(host.machine === "server" ? { fromServer: true } : {}),
      fromUpdate: host.updates.state,
      settings: Object.fromEntries([...settings].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      skills: syncedSkills,
      network: network.members(),
      peers: trimmed
        ? []
        : host.db.peers().map((p) => ({
            hostId: p.hostId,
            hostName: p.hostName,
            address: p.address,
            reachable: p.lastReachedAt !== null && p.lastError === null,
            machine: hardware(host.peerBook.machineOf(p.hostId)),
            ...(host.peerBook.machineOf(p.hostId) === "server" ? { server: true } : {}),
            clients: host.peerBook.clientsOf(p.hostId),
            threads: host.peerBook.threadsOf(p.hostId),
            update: host.peerBook.updateOf(p.hostId),
          })),
      devices,
      threads: trimmed ? [] : threads,
    };
  };
  const applySkill = (entry: SkillEntry): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const home = needs.home();
      const config = structuredClone(host.settings.current.skills);
      if (entry.deleted) {
        if (home === null) return false;
        yield* skills.uninstall(
          needs.targets,
          root,
          home,
          entry.name,
          host.db.projects().map((p) => p.path),
        );
        return !skills.removeSkill(config, entry.name) || host.settings.set([["skills", config]], false) === null;
      }
      if (entry.skillMd !== null) {
        if (Buffer.byteLength(entry.skillMd) > 256 * 1024) return false;
        yield* Effect.promise(() => mkdir(join(root, entry.name), { recursive: true }));
        yield* Effect.try(() => writeAtomic(join(root, entry.name, "SKILL.md"), entry.skillMd!));
      }
      let installed: InstalledSkill;
      if (existsSync(join(root, entry.name, "SKILL.md")))
        installed = {
          name: entry.name,
          source: entry.source,
          skill_id: entry.skillId,
          description: entry.description,
          installed_at: entry.updatedAt,
        };
      else if (entry.source !== "")
        installed = yield* registry.installFromGithub(
          root,
          { source: entry.source, skillId: entry.skillId, name: entry.name, installs: 0, isOfficial: false },
          needs.http,
        );
      else return false;
      skills.upsertSkill(config, installed);
      skills.setGlobalSkill(config, entry.name, entry.globalEnabled);
      return host.settings.set([["skills", config]], false) === null;
    }).pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.catchDefect(() => Effect.succeed(false)),
    );
  const apply = (payload: SyncPayload): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      let changed = needs.observations?.addFromPeer(payload.observations) ?? false;
      const winners: [string, SettingEntry][] = [];
      for (const [path, original] of Object.entries(payload.settings)) {
        if (!isSharedSetting(path)) continue;
        const entry = { ...original, updatedAt: clampTimestamp(original.updatedAt, now()) };
        const current = row("sync", path, settingEntry);
        if (current === null || newer(entry.updatedAt, entry.origin, current.updatedAt, current.origin))
          winners.push([path, entry]);
      }
      const batch = winners.map(([path, entry]) => [path, entry.value] as const);
      const good =
        host.settings.set(batch, false) === null
          ? winners
          : winners.filter(([path, entry]) => host.settings.set([[path, entry.value]], false) === null);
      for (const [path, entry] of good) host.db.setSetting("sync", path, entry);
      changed ||= good.length > 0;
      let dirty = false;
      for (const [name, original] of Object.entries(payload.skills)) {
        if (name !== original.name || !skills.validSkillName(name)) continue;
        const entry = { ...original, updatedAt: clampTimestamp(original.updatedAt, now()) };
        yield* needs.lock.withPermit(
          Effect.gen(function* () {
            const current = row("skills_sync", name, skillEntry);
            if (current !== null && !newer(entry.updatedAt, entry.origin, current.updatedAt, current.origin)) return;
            if (yield* applySkill(entry)) {
              host.db.setSetting("skills_sync", name, entry);
              dirty = true;
              changed = true;
            }
          }),
        );
      }
      if (dirty) needs.syncSkills(null);
      return changed;
    });
  return { build, apply, recordChange, recordUpsert, recordRemove };
}
