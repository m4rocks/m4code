import { Effect } from "effect";

import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { UsageWindow } from "@/protocol/UsageWindow";

import { type Failure, refuse } from "../base/errors.ts";
import { at, integer } from "../base/json.ts";
import type { Harnesses } from "../core/harnesses.ts";
import type { SettingsService } from "../core/settings.ts";
import type { Adapter } from "../harness/adapter.ts";
import type { PaceWindow, PeerUsage } from "../harness/limits/pace.ts";
import type { Pool } from "../harness/limits/pool.ts";
import type { Area } from "../rpc/dispatch.ts";
import type { Db } from "../store/db.ts";
import type { UsageLimits } from "../store/limits.ts";
import { enabledHarnessesList, executablePath } from "../store/settings.ts";
import type { StoredWindow } from "../store/usage.ts";
import { freshWindows, hasHeadroom, isScoped, limitsOf, modelWindows, paceWindowsOf, percent, rowsOf, shownWindows, summaryOf, WINDOWS } from "./windows.ts";

/** How old a reading may be before it is taken again, for an adapter that names no interval of its own. */
const STALE_MS = 2 * 60 * 1000;
/** How often the host looks for readings that are due, so the meters move without anyone pressing refresh. */
const POLL = "15 seconds";
/** How long an agent gets to answer before its stored reading is used instead. */
const PATIENCE = "20 seconds";

export interface UsageNeeds {
  readonly db: Db;
  readonly settings: SettingsService;
  readonly harnesses: Harnesses;
  readonly adapter: (harness: Harness) => Adapter;
  readonly publish: (event: Event) => void;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  /** Runs a lookup alone among those of its agent, or answers null at once when another one runs. */
  readonly alone: <A>(harness: Harness, read: Effect.Effect<A, Failure>) => Effect.Effect<A | null, Failure>;
  /** Readings changed: learn from the difference. */
  readonly observed: (harness: Harness, before: readonly StoredWindow[]) => void;
  /** Harnesses a session on this one may start subagents on. */
  readonly targets: (harness: Harness) => readonly string[];
  /** A test host's agent stands in for every harness, whose real programs must not run beside it. */
  readonly fakeAgent: boolean;
}

/**
 * The agents' own limits: each adapter reads its provider's usage windows without spending tokens. Readings are
 * stored, so a client draws them at once, and taken again when they are old.
 */
export class Usage {
  readonly #needs: UsageNeeds;
  /** Read now, so overlapping turns and polls do not read twice. */
  readonly #reading = new Set<Harness>();

  constructor(needs: UsageNeeds) {
    this.#needs = needs;
  }

  windows(now = Date.now()): UsageWindow[] {
    return shownWindows(this.#needs.db.usageWindows(), now);
  }

  limits(harness: Harness, model: string | null): UsageLimits {
    return limitsOf(this.#needs.db.usageWindows(), harness, model);
  }

  paceWindows(harness: Harness, model: string | null): PaceWindow[] {
    return paceWindowsOf(this.#needs.db.usageWindows(), harness, model);
  }

  /** The enabled agents whose limits can be read. */
  get #readable(): Harness[] {
    return enabledHarnessesList(this.#needs.settings.current).filter((harness) => this.#needs.adapter(harness).usage !== null);
  }

  /** The agents due a reading: whose stored windows are older than the adapter's own interval, and whose last try is too, so
   * one that answers with nothing is not asked on every poll. */
  due(now: number): Harness[] {
    const { db, adapter } = this.#needs;
    const stored = db.usageWindows();
    return this.#readable.filter((harness) => {
      const checked = stored.filter((row) => row.harness === harness).map((row) => row.checkedAt);
      const tried = integer(db.setting("usage", harness));
      const after = adapter(harness).usage?.everyMs ?? STALE_MS;
      return [...checked, ...(tried === null ? [] : [tried])].every((time) => now - time > after);
    });
  }

  /** Read what is due, now and then, until the host ends. The first look waits, so startup's model lookups go first. */
  readonly poll: Effect.Effect<void> = Effect.suspend(() => {
    if (this.#needs.fakeAgent) return Effect.void;
    const look = Effect.suspend(() => this.refresh(this.due(Date.now()))).pipe(
      Effect.catchCause((cause) => Effect.logWarning("usage poll pass failed", { cause: String(cause) })),
    );
    return Effect.forever(Effect.andThen(Effect.sleep(POLL), look));
  });

  refreshAfterTurn(harness: Harness): void {
    const { adapter, fakeAgent, fork } = this.#needs;
    if (!fakeAgent && adapter(harness).usage?.afterTurn === true) fork(this.refresh([harness]));
  }

  /** Read these agents again and store what they say. Each has its own time to answer, so a slow or stuck one never holds
   * up or discards another's reading. */
  refresh(harnesses: readonly Harness[]): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const free = harnesses.filter((harness) => !this.#reading.has(harness));
      const read = yield* Effect.forEach(free, (harness) => this.#read(harness), { concurrency: "unbounded" });
      if (read.includes(true)) this.#publish();
    });
  }

  #read(harness: Harness): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      const { adapter, alone, db, settings } = this.#needs;
      const { usage } = adapter(harness);
      if (usage === null) return Effect.succeed(false);
      this.#reading.add(harness);
      db.setSetting("usage", harness, Date.now());
      return alone(harness, usage.read(executablePath(settings.current, harness))).pipe(
        Effect.timeoutOrElse({ duration: PATIENCE, orElse: () => Effect.succeed(null) }),
        Effect.map((pools) => pools !== null && this.store(harness, pools)),
        Effect.catch((error) => Effect.as(Effect.logWarning("usage refresh failed", { harness, why: error.message }), false)),
        Effect.ensuring(Effect.sync(() => void this.#reading.delete(harness))),
      );
    });
  }

  /** Keep a complete reading. Whether the stored windows changed. */
  store(harness: Harness, pools: readonly Pool[]): boolean {
    const { adapter, db, observed } = this.#needs;
    const rows = rowsOf(harness, pools, Date.now());
    // A plan that ended takes its meters with it.
    const gone = pools.length === 0 && adapter(harness).usage?.optional === true && db.usageWindows().some((row) => row.harness === harness);
    if (rows.length === 0 && !gone) return false;
    const before = db.usageWindows();
    db.replaceUsageWindows(harness, rows);
    observed(harness, before);
    return true;
  }

  /** Keep one window an agent reported in the middle of its work. */
  recordRateLimit(harness: Harness, kind: string, utilization: number, resetsAtSeconds: number | null): void {
    const window = WINDOWS.find((known) => known.id === kind);
    if (window === undefined) return;
    const { db, observed } = this.#needs;
    const before = db.usageWindows();
    db.saveUsageWindow(harness, kind, window.label, percent(utilization), resetsAtSeconds === null ? null : resetsAtSeconds * 1000, window.minutes);
    observed(harness, before);
    this.#publish();
  }

  #publish(): void {
    this.#needs.publish({ type: "usage", windows: this.windows() });
  }

  /** What the other agents this one may start subagents on have left. */
  peers(parent: Harness, now: number): PeerUsage[] {
    const { adapter, db, harnesses, targets } = this.#needs;
    const allowed = targets(parent);
    const stored = db.usageWindows();
    return harnesses.atOnce
      .filter((info) => info.harness !== parent && allowed.includes(info.harness) && info.enabled && info.problem === null && info.models.length > 0)
      .map(({ harness, models }) => {
        const names = { harnessKey: harness, harnessName: adapter(harness).name };
        const rows = freshWindows(stored, harness, now);
        if (rows.length === 0) {
          const source = adapter(harness).usage;
          const tracked = source !== null && (source.optional !== true || stored.some((row) => row.harness === harness));
          return { ...names, summary: tracked ? "no recent usage reading" : "usage not tracked", hasHeadroom: !tracked, knownUsage: false };
        }
        // Judged by model, so one spent group (Antigravity's Claude and GPT models) does not hide a healthy one beside it.
        const groups = models.map((model) => modelWindows(rows, harness, model.id)).filter((group) => group.length > 0);
        // A model outside every scoped window has no limit to run into.
        const free = rows.every(isScoped) && models.some((model) => modelWindows(rows, harness, model.id).length === 0);
        const room = free || (groups.length > 0 ? groups : [rows]).some((group) => group.every((row) => hasHeadroom(row, now)));
        return { ...names, summary: summaryOf(rows, now), hasHeadroom: room, knownUsage: true };
      });
  }

  /** A line for each enabled agent with a fresh reading, for an agent that asks which models there are. */
  overview(now: number): string | null {
    const { adapter, db, settings } = this.#needs;
    const stored = db.usageWindows();
    const lines = enabledHarnessesList(settings.current).flatMap((harness) => {
      const rows = freshWindows(stored, harness, now);
      return rows.length === 0 ? [] : [`- ${adapter(harness).name} (${harness}): ${summaryOf(rows, now)}`];
    });
    return lines.length === 0 ? null : `Usage & pace:\n${lines.join("\n")}`;
  }

  /** `usage.*`. */
  readonly methods: Area = (_client, method, params) =>
    Effect.gen({ self: this }, function* () {
      if (method !== "usage.windows") return yield* refuse("unsupported", `${method} is not available yet.`);
      // A client asking for a fresh reading (the footer's refresh) reads every agent, not only those that are due.
      const force = at(params, "force") === true && !this.#needs.fakeAgent;
      yield* this.refresh(force ? this.#readable : this.#needs.fakeAgent ? [] : this.due(Date.now()));
      return this.windows();
    });
}
