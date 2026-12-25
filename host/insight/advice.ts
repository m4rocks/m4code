import { Effect } from "effect";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ReviewChoice } from "@/protocol/ReviewChoice";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, count, isObject, list, text } from "../base/json.ts";
import type { LiveSessions } from "../core/live.ts";
import { isBusy } from "../core/sessions.ts";
import type { SettingsService } from "../core/settings.ts";
import { cacheMinutes } from "../harness/compaction.ts";
import { formatResetIn } from "../harness/limits/pace.ts";
import type { Area } from "../rpc/dispatch.ts";
import type { Db } from "../store/db.ts";
import type { StoredWindow } from "../store/usage.ts";
import { HARNESSES } from "../store/wire.ts";
import { modelWindows, paceOf } from "../usage/windows.ts";
import type { Observations } from "./observations.ts";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** `wanted` when the model takes it, else the closest it does take: the next one up, short of max, or the next one down. One
 * m4code does not know passes through, and so does any when the model's own are unknown. */
export function fitted(levels: readonly Effort[], wanted: string | null): string | null {
  const rank = EFFORTS.indexOf(wanted as Effort);
  if (rank < 0 || levels.length === 0 || levels.includes(wanted as Effort)) return wanted;
  const sorted = EFFORTS.filter((effort) => levels.includes(effort));
  const up = sorted.find((effort) => EFFORTS.indexOf(effort) > rank && effort !== "max");
  return up ?? sorted.findLast((effort) => EFFORTS.indexOf(effort) < rank) ?? sorted[0] ?? wanted;
}

/** How much thinking a worker does: a strong worker gets the user's default effort, a fast one the lowest. */
export type Level = "light" | "normal";

/** Null keeps the agent's own default. Max is never chosen: it is the user's to pick. */
export function effortFor(level: Level, levels: readonly Effort[], usual: Effort | null): Effort | null {
  const usable = EFFORTS.filter((effort) => effort !== "max" && levels.includes(effort));
  if (usable.length === 0) return null;
  if (level === "light") return usable[0] ?? null;
  return usual !== null && levels.includes(usual) ? usual : null;
}

/** A suggestion to go on with another agent. */
export interface Nudge {
  readonly kind: "limit" | "cache" | "pace" | "unused";
  readonly text: string;
  readonly harness: Harness;
  readonly model: string | null;
}

/** What is left of an agent's tightest usage window. */
interface Room {
  readonly left: number;
  readonly label: string;
  readonly reset: number | null;
  readonly ahead: number;
}

const HOUR = 3_600_000;

function roomIn(windows: readonly StoredWindow[], harness: Harness, model: string | null, now: number): Room | null {
  let tightest: Room | null = null;
  for (const window of modelWindows(windows, harness, model)) {
    if (window.usedPct === null || (window.resetsAt !== null && window.resetsAt <= now) || now - window.checkedAt >= HOUR) continue;
    const pace = paceOf(window, now);
    const room = { left: 100 - window.usedPct, label: window.label, reset: window.resetsAt, ahead: pace.kind === "ahead" ? pace.points : 0 };
    if (tightest === null || room.left < tightest.left) tightest = room;
  }
  return tightest;
}

export interface AdviceNeeds {
  readonly db: Db;
  readonly settings: SettingsService;
  readonly live: LiveSessions;
  readonly observations: Observations;
  readonly agents: () => readonly HarnessInfo[];
  readonly nameOf: (harness: Harness) => string;
}

/** What m4code suggests on its own: an effort the model takes, and another agent when there is a clear reason. */
export class Advice {
  readonly #needs: AdviceNeeds;

  constructor(needs: AdviceNeeds) {
    this.#needs = needs;
  }

  /** On until switched off. The reserve is the share of a window below which another agent is suggested. */
  get #config(): { readonly suggestions: boolean; readonly reserve: number } {
    const saved = at(this.#needs.db.setting("environment", "client"), "intelligence");
    const [suggestions, reserve] = [at(saved, "suggestions"), at(saved, "reserve")];
    return { suggestions: suggestions === undefined || suggestions === true, reserve: typeof reserve === "number" ? reserve : 15 };
  }

  get suggests(): boolean {
    return this.#config.suggestions;
  }

  get reserve(): number {
    return this.#config.reserve;
  }

  /** The share left of a model's tightest usage window that was read in the last hour; null when none was. */
  roomLeft(harness: Harness, model: string | null, now = Date.now()): number | null {
    return roomIn(this.#needs.db.usageWindows(), harness, model, now)?.left ?? null;
  }

  /** The efforts a model takes, as far as its agent said. */
  #efforts(harness: Harness, model: string | null): readonly Effort[] {
    const info = this.#needs.agents().find((agent) => agent.harness === harness);
    return info?.models.find((known) => known.id === model)?.efforts ?? info?.efforts ?? [];
  }

  /** A default effort the model lacks would otherwise fail the session's first request. */
  fitEffort(harness: Harness, model: string | null, wanted: string | null): string | null {
    return fitted(this.#efforts(harness, model), wanted);
  }

  workerEffort(harness: Harness, model: string | null, level: Level): Effort | null {
    return effortFor(level, this.#efforts(harness, model), this.#needs.settings.current.new_session.effort);
  }

  bust(threadId: string, why: string): void {
    this.#needs.db.updateThreadMeta(threadId, (meta) => {
      meta["cacheBust"] = why;
    });
  }

  /** Whether the session has most likely sat idle past its cache's lifetime. A compaction or a rewind changes what the next
   * turn can reuse, but nothing has expired. */
  isCold(thread: ThreadSummary, now = Date.now()): boolean {
    const { db, live, observations } = this.#needs;
    const { cacheExpired } = live.state(thread.id);
    if (cacheExpired !== undefined) return cacheExpired;
    // No running session to ask: go by the last turn and the known lifetime.
    const last = count(db.threadMeta(thread.id)["lastTurnEnd"]);
    const minutes = last === null ? null : (cacheMinutes(thread.harness, null) ?? observations.measuredMinutes(thread));
    return last !== null && minutes !== null && now - last > minutes * 60_000;
  }

  /** A model to suggest on another agent: one the user starred there, the new-session model if that agent is the default
   * one, or its first. */
  #modelOn(harness: Harness): string | null {
    const { agents, db, settings } = this.#needs;
    const info = agents().find((agent) => agent.harness === harness);
    if (info === undefined) return null;
    const starred = list(at(db.setting("environment", "client"), "favoriteModels"))
      .map((key) => text(key) ?? "")
      .find((key) => key.startsWith(`${harness}:`))
      ?.slice(harness.length + 1);
    if (info.models.some((model) => model.id === starred)) return starred ?? null;
    const { harness: usual, new_session } = settings.current;
    return (usual === harness ? new_session.model : null) ?? info.models[0]?.id ?? null;
  }

  /**
   * One suggestion to use another agent, when there is a clear reason: the current one is low or spends too fast, the
   * session's cache is gone so switching is cheap, or another is about to reset with most of its window unused. Never in the
   * middle of a turn, and never to a subagent, whose parent chose its agent.
   */
  nudge(threadId: string | null, harness: string | null, now = Date.now()): Nudge | null {
    const { agents, db, nameOf } = this.#needs;
    const { suggestions, reserve } = this.#config;
    if (!suggestions) return null;
    const thread = threadId === null ? null : db.thread(threadId);
    if (thread !== null && (isBusy(thread.status) || (thread.parentId !== null && !thread.side))) return null;
    const current = thread?.harness ?? HARNESSES.find((known) => known === harness);
    if (current === undefined) return null;
    const windows = db.usageWindows();
    const here = roomIn(windows, current, thread?.model ?? this.#modelOn(current), now);
    if (here === null) return null;
    const others = agents().flatMap((agent) => {
      if (!agent.enabled || agent.problem !== null || agent.harness === current || agent.models.length === 0) return [];
      const room = roomIn(windows, agent.harness, this.#modelOn(agent.harness), now);
      return room === null ? [] : [{ harness: agent.harness, ...room }];
    });
    const most = <T extends Room>(rooms: readonly T[]) => rooms.reduce<T | null>((best, room) => (best === null || room.left >= best.left ? room : best), null);
    const best = most(others);
    if (best === null) return null;
    const percent = (left: number) => `${left.toFixed(0)}%`;
    // The same countdown the usage meters show, so a suggestion never disagrees with them.
    const until = (reset: number | null) => (reset === null ? "an unknown time" : (formatResetIn(reset, now) ?? "a moment"));
    const [name, other] = [nameOf(current), nameOf(best.harness)];
    const theirs = `${other} has ${percent(best.left)} of its ${best.label} limit left`;
    const suggest = (kind: Nudge["kind"], words: string, target: Harness): Nudge => ({ kind, text: words, harness: target, model: this.#modelOn(target) });
    if (here.left <= reserve && best.left >= here.left + 20) {
      return suggest("limit", `${name} has ${percent(here.left)} of its ${here.label} limit left (resets in ${until(here.reset)}). ${theirs}.`, best.harness);
    }
    if (thread !== null && best.left >= here.left + 25 && this.isCold(thread, now)) {
      return suggest(
        "cache",
        `This session's cache has most likely expired, so switching costs little now. ${theirs}; ${name} has ${percent(here.left)} of its ${here.label} limit left.`,
        best.harness,
      );
    }
    if (here.ahead >= 15 && best.left >= here.left + 25) {
      return suggest("pace", `At this pace ${name} runs out before its ${here.label} limit resets in ${until(here.reset)}. ${theirs}.`, best.harness);
    }
    if (thread !== null) return null;
    const soon = most(others.filter((room) => room.left >= 50 && room.left > here.left && room.reset !== null && room.reset - now < 90 * 60_000));
    if (soon === null) return null;
    return suggest("unused", `${nameOf(soon.harness)}'s ${soon.label} limit resets in ${until(soon.reset)} with ${percent(soon.left)} unused.`, soon.harness);
  }

  /** The advisor chosen for this session, else the one in the settings, as `harness:model`. */
  preferredAdvisor(threadId: string): string | null {
    const { db, settings } = this.#needs;
    const chosen = readModel(db.threadMeta(threadId)["advisorModel"]) ?? settings.current.advisor_model;
    return chosen === null ? null : `${chosen.harness}:${chosen.id}`;
  }

  /**
   * Who reviews this session's finished requests: its own choice, else the setting. Null when review is off, and a null
   * model leaves the choice to m4code.
   */
  reviewChoice(threadId: string): { readonly model: string | null } | null {
    const { db, settings } = this.#needs;
    const own = readChoice(db.threadMeta(threadId)["reviewModel"]);
    const chosen = own === "auto" ? null : (own ?? settings.current.review_model);
    if (chosen === "none") return null;
    return { model: chosen === null ? null : `${chosen.harness}:${chosen.id}` };
  }

  /** `intelligence.*`. */
  readonly methods: Area = (_client, method, params) =>
    Effect.suspend((): Effect.Effect<unknown, RpcError> => {
      const { db } = this.#needs;
      const id = text(at(params, "id"));
      if (method === "intelligence.nudge") return Effect.succeed(this.nudge(id, text(at(params, "harness"))));
      const malformed = refuse("bad_request", "Malformed intelligence request.");
      if (method === "intelligence.session") {
        if (id === null) return malformed;
        const meta = db.threadMeta(id);
        return Effect.succeed({ advisor: meta["advisorModel"] ?? null, review: meta["reviewModel"] ?? null });
      }
      if (method !== "intelligence.advisor") return refuse("unsupported", "Unknown intelligence method.");
      // `{ harness, id }`, or null to follow the setting. With `role: "review"` it is the reviewer's, which may also be
      // `"none"` or `"auto"`.
      const asked = at(params, "model") ?? null;
      const role = at(params, "role") ?? "advisor";
      const model = role === "review" ? readChoice(asked) : readModel(asked);
      if (id === null || (role !== "advisor" && role !== "review") || (asked !== null && model === null)) return malformed;
      db.updateThreadMeta(id, (meta) => {
        meta[role === "review" ? "reviewModel" : "advisorModel"] = model;
      });
      return Effect.succeed(true);
    });
}

const readChoice = (value: unknown): ReviewChoice | null => (value === "none" || value === "auto" ? value : readModel(value));

function readModel(value: unknown): { readonly harness: Harness; readonly id: string } | null {
  if (!isObject(value)) return null;
  const [harness, id] = [HARNESSES.find((known) => known === value["harness"]), text(value["id"])];
  return harness === undefined || id === null ? null : { harness, id };
}
