import type { Device } from "@/protocol/Device";
import type { MachineKind } from "@/protocol/MachineKind";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { HarnessUpdateState, UpdateState, UpdateStatus, UpdateTarget } from "@/protocol/UpdateState";

import { versionRefusal } from "../base/protocol.ts";
import * as d from "../store/decode.ts";
import { clientKind, harness, permission, threadStatus } from "../store/wire.ts";

// These host-to-host envelopes are not protocol types; their contained public types come from the shared protocol.
export interface SettingEntry {
  readonly value: unknown;
  readonly updatedAt: number;
  readonly origin: string;
}
export interface SkillEntry {
  readonly name: string;
  readonly source: string;
  readonly skillId: string;
  readonly description: string;
  readonly globalEnabled: boolean;
  readonly deleted: boolean;
  readonly updatedAt: number;
  readonly origin: string;
  readonly skillMd: string | null;
}
export interface AdvertisedPeer {
  readonly hostId: string;
  readonly hostName: string;
  readonly address: string;
  readonly machine: MachineKind | null;
  readonly reachable: boolean;
  readonly clients: readonly Device[];
  readonly threads: readonly ThreadSummary[];
  readonly update?: UpdateState | null;
}
export interface SyncPayload {
  readonly protocolVersion: number;
  readonly observations: readonly unknown[];
  readonly fromEnvironmentId: string;
  readonly fromHostName: string;
  readonly fromAddress: string | null;
  readonly fromMachine: MachineKind | null;
  readonly fromUpdate?: UpdateState | null;
  readonly settings: Readonly<Record<string, SettingEntry>>;
  readonly skills: Readonly<Record<string, SkillEntry>>;
  readonly peers: readonly AdvertisedPeer[];
  readonly devices: readonly Device[];
  readonly threads: readonly ThreadSummary[];
}
export const machine = d.variant<MachineKind>(["desktop", "laptop"]);
export const updateStatus = d.variant<UpdateStatus>(["idle", "checking", "ready", "waitingForIdle", "installing", "error"]);
export const updateTarget = d.variant<UpdateTarget>(["app", "harnesses", "all"]);
export const harnessUpdateState: d.Decoder<HarnessUpdateState> = (raw) => {
  const p = d.object(raw);
  const updatedAt = d.maybe(p, "updatedAt", d.i64);
  return {
    harness: d.required(p, "harness", harness),
    name: d.required(p, "name", d.string),
    current: d.maybe(p, "current", d.string),
    latest: d.maybe(p, "latest", d.string),
    canUpdate: d.required(p, "canUpdate", d.boolean),
    selfUpdates: d.required(p, "selfUpdates", d.boolean),
    status: d.required(p, "status", updateStatus),
    waitingSessions: d.required(p, "waitingSessions", d.u32),
    error: d.maybe(p, "error", d.string),
    checkedAt: d.maybe(p, "checkedAt", d.i64),
    ...(updatedAt === null ? {} : { updatedAt }),
  };
};
export const updateState: d.Decoder<UpdateState> = (raw) => {
  const p = d.object(raw);
  const updatedAt = d.maybe(p, "updatedAt", d.i64);
  const harnesses = d.maybe(p, "harnesses", (v) => {
    const list = d.array(harnessUpdateState)(v);
    if (list.length > 16) throw new d.Invalid("too many harness update entries");
    const seen = new Set<string>();
    for (const entry of list) {
      if (seen.has(entry.harness)) throw new d.Invalid("duplicate harness update entry");
      seen.add(entry.harness);
    }
    return list;
  });
  return {
    canUpdate: d.required(p, "canUpdate", d.boolean),
    version: d.required(p, "version", d.string),
    status: d.required(p, "status", updateStatus),
    availableVersion: d.maybe(p, "availableVersion", d.string),
    waitingSessions: d.required(p, "waitingSessions", d.u32),
    error: d.maybe(p, "error", d.string),
    checkedAt: d.maybe(p, "checkedAt", d.i64),
    ...(updatedAt === null ? {} : { updatedAt }),
    ...(harnesses === null ? {} : { harnesses }),
  };
};
export const settingEntry: d.Decoder<SettingEntry> = (raw) => {
  const p = d.object(raw);
  return {
    value: d.required(p, "value", (v) => v),
    updatedAt: d.required(p, "updatedAt", d.i64),
    origin: d.required(p, "origin", d.string),
  };
};
export const skillEntry: d.Decoder<SkillEntry> = (raw) => {
  const p = d.object(raw);
  return {
    name: d.required(p, "name", d.string),
    source: d.required(p, "source", d.string),
    skillId: d.required(p, "skillId", d.string),
    description: d.optional(p, "description", d.string, ""),
    globalEnabled: d.required(p, "globalEnabled", d.boolean),
    deleted: d.required(p, "deleted", d.boolean),
    updatedAt: d.required(p, "updatedAt", d.i64),
    origin: d.required(p, "origin", d.string),
    skillMd: d.maybe(p, "skillMd", d.string),
  };
};
export const threadSummary: d.Decoder<ThreadSummary> = (raw) => {
  const p = d.object(raw);
  const s = (key: string) => d.required(p, key, d.string);
  const opt = (key: string) => d.maybe(p, key, d.string);
  const n = (key: string) => d.required(p, key, d.u64);
  const stamp = (key: string) => d.maybe(p, key, d.i64);
  const context = d.maybe(p, "context", (raw) => {
    const c = d.object(raw);
    return { used: d.required(c, "used", d.u64), size: d.required(c, "size", d.u64) };
  });
  return {
    id: s("id"),
    projectId: opt("projectId"),
    cwd: s("cwd"),
    title: s("title"),
    harness: d.required(p, "harness", harness),
    model: opt("model"),
    effort: opt("effort"),
    permission: d.maybe(p, "permission", permission),
    status: d.required(p, "status", threadStatus),
    statusReason: opt("statusReason"),
    createdAt: n("createdAt"),
    lastActivity: n("lastActivity"),
    lastVisitedAt: stamp("lastVisitedAt"),
    snoozedUntil: stamp("snoozedUntil"),
    pinnedAt: stamp("pinnedAt"),
    closedAt: stamp("closedAt"),
    parentId: opt("parentId"),
    side: d.required(p, "side", d.boolean),
    worktree: opt("worktree"),
    tokens: n("tokens"),
    costUsd: d.maybe(p, "costUsd", (v) => {
      if (typeof v !== "number" || !Number.isFinite(v)) throw d.wrongType(v, "f64");
      return v;
    }),
    context,
    position: stamp("position"),
    ...(p["currentStep"] == null ? {} : { currentStep: d.string(p["currentStep"]) }),
    ...(p["limitResetsAt"] == null ? {} : { limitResetsAt: d.u64(p["limitResetsAt"]) }),
    ...(p["resumes"] === undefined ? {} : { resumes: d.boolean(p["resumes"]) }),
    native: d.optional(p, "native", d.boolean, false),
  };
};
export const device: d.Decoder<Device> = (raw) => {
  const p = d.object(raw);
  return {
    id: d.required(p, "id", d.string),
    name: d.required(p, "name", d.string),
    scopes: d.required(p, "scopes", d.array(d.string)),
    pairedAt: d.required(p, "pairedAt", d.u64),
    lastSeenAt: d.maybe(p, "lastSeenAt", d.u64),
    current: d.required(p, "current", d.boolean),
    online: d.required(p, "online", d.boolean),
    clientKind: d.maybe(p, "clientKind", clientKind),
    clientId: d.maybe(p, "clientId", d.string),
    peerLink: d.optional(p, "peerLink", d.boolean, false),
  };
};
export function decodeSync(raw: unknown): SyncPayload {
  const refused = versionRefusal(raw);
  if (refused !== null) throw refused;
  const p = d.object(raw);
  const advertised: d.Decoder<AdvertisedPeer> = (raw) => {
    const a = d.object(raw);
    return {
      hostId: d.required(a, "hostId", d.string),
      hostName: d.required(a, "hostName", d.string),
      address: d.required(a, "address", d.string),
      machine: d.maybe(a, "machine", machine),
      reachable: d.optional(a, "reachable", d.boolean, true),
      clients: d.optional(a, "clients", d.array(device), []),
      threads: d.optional(a, "threads", d.array(threadSummary), []),
      update: d.maybe(a, "update", updateState),
    };
  };
  return {
    protocolVersion: 2,
    fromEnvironmentId: d.required(p, "fromEnvironmentId", d.string),
    fromHostName: d.required(p, "fromHostName", d.string),
    fromAddress: d.maybe(p, "fromAddress", d.string),
    fromMachine: d.maybe(p, "fromMachine", machine),
    fromUpdate: d.maybe(p, "fromUpdate", updateState),
    observations: d.optional(
      p,
      "observations",
      d.array((v) => v),
      [],
    ),
    settings: d.optional(p, "settings", d.sortedMap(settingEntry), {}),
    skills: d.optional(p, "skills", d.sortedMap(skillEntry), {}),
    peers: d.optional(p, "peers", d.array(advertised), []),
    devices: d.optional(p, "devices", d.array(device), []),
    threads: d.optional(p, "threads", d.array(threadSummary), []),
  };
}
export const newer = (ts: number, origin: string, before: number, source: string): boolean =>
  ts > before || (ts === before && origin > source);
export const clampTimestamp = (ts: number, now: number): number => Math.min(ts, Math.min(Number.MAX_SAFE_INTEGER, now + 300_000));
