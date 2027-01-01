import { Clock, Effect } from "effect";

import type { Effort } from "@/protocol/Effort";
import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { retryWait } from "../base/retry.ts";
import type { Adapter, AuthReading, HarnessCatalog } from "../harness/adapter.ts";
import { allows, type Group, GROUPS } from "../harness/capabilities.ts";
import { offeredPermissions } from "../harness/permission.ts";
import { canBlockWrites } from "../platform/write-block.ts";
import {
  aggregatedModelsFor,
  type CatalogModel,
  enabledHarnessesList,
  harnessModels,
  setHarnessModels,
  setHarnessModes,
  type Settings,
} from "../store/settings.ts";
import type { SettingsService } from "./settings.ts";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** Page views refresh an agent's models at most this often. */
const PAGE_COOLDOWN_MS = 60_000;

export interface HarnessesNeeds {
  readonly adapters: readonly Adapter[];
  readonly settings: SettingsService;
  readonly publish: (event: Event) => void;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  /** Ask an agent which models and modes it offers this account. */
  readonly probe: (adapter: Adapter) => Effect.Effect<HarnessCatalog, Failure>;
  /** The sign-in readings of the one maintenance the host shares, which alone keeps them: `reading` reads an adapter's
   * sign-in (from its cache while fresh), `last` is the last one it recorded, and `forget` drops the cache so the next
   * reading is fresh. */
  readonly signIn: {
    readonly reading: (adapter: Adapter) => Effect.Effect<AuthReading>;
    readonly last: (harness: Harness) => AuthReading;
    readonly forget: (harness: Harness) => void;
  };
  /** A dev or test host's agent stands in for every harness, whose real programs must then stay out of it. */
  readonly fakeAgent: boolean;
}

/** The agents this host can run: what each can do, which models it offers, and why one cannot run, in words. */
export class Harnesses {
  readonly #needs: HarnessesNeeds;
  #known: readonly HarnessInfo[] = [];
  /** Asked for its models now, so a second refresh doesn't ask again. */
  readonly #probing = new Set<Harness>();
  /** Why the last lookup of an agent's models failed, shown as its reason until one succeeds. */
  readonly #lookupErrors = new Map<Harness, string>();
  /** Consecutive failed lookups per agent; a success resets them. */
  readonly #failures = new Map<Harness, number>();
  /** When a failed lookup's own retry is due, and the token its timer checks before starting. */
  readonly #retryAt = new Map<Harness, number>();
  readonly #retryToken = new Map<Harness, number>();
  /** When a page view last started a lookup for an agent. */
  readonly #pageTriggered = new Map<Harness, number>();
  /** Agents whose sign-in changed while a lookup was already running. */
  readonly #againAfterLookup = new Set<Harness>();

  constructor(needs: HarnessesNeeds) {
    this.#needs = needs;
  }

  /** The agents as last looked up. Looks when nobody has yet. */
  get list(): Effect.Effect<readonly HarnessInfo[]> {
    return Effect.suspend(() => {
      if (this.#known.length > 0) return Effect.succeed(this.#known);
      return Effect.tap(this.look, (fresh) => Effect.sync(() => void (this.#known = fresh)));
    });
  }

  /** The agents without waiting for their programs to be found: what is known, or what the settings say while a look starts
   * in the background. */
  get atOnce(): readonly HarnessInfo[] {
    if (this.#known.length > 0) return this.#known;
    this.refresh();
    return this.#build(() => null);
  }

  /** Look for every agent's program again, without telling anyone. */
  get look(): Effect.Effect<readonly HarnessInfo[]> {
    if (this.#needs.fakeAgent) return Effect.sync(() => this.#build(() => null));
    const missing = Effect.forEach(
      this.#needs.adapters,
      (adapter) =>
        Effect.match(adapter.server, {
          onFailure: (error): readonly [Harness, string | null] => [adapter.harness, error.message],
          onSuccess: (): readonly [Harness, string | null] => [adapter.harness, null],
        }),
      { concurrency: "unbounded" },
    );
    // A switched-off agent is read only while it is known signed out: its open sessions are blocked until it is not.
    const signIns = Effect.forEach(
      this.#needs.adapters.filter((adapter) => this.#enabled(adapter.harness) || this.isSignedOut(adapter.harness)),
      (adapter) => this.#needs.signIn.reading(adapter),
      { concurrency: "unbounded", discard: true },
    );
    return Effect.map(Effect.all([missing, signIns]), ([found]) => {
      const problems = new Map(found);
      return this.#build((harness) => problems.get(harness) ?? null);
    });
  }

  #build(missing: (harness: Harness) => string | null): readonly HarnessInfo[] {
    const settings = this.#needs.settings.current;
    const enabled = enabledHarnessesList(settings);
    return this.#needs.adapters.map((adapter) => {
      const { harness, steeringReason } = adapter;
      const problem = missing(harness);
      return {
        harness,
        name: adapter.name,
        enabled: enabled.includes(harness),
        problem,
        checking: this.#probing.has(harness),
        modelsError: this.#lookupErrors.get(harness) ?? null,
        // Only what the agent itself reported; never made-up placeholders. A failed refresh keeps the last known list.
        models: problem === null ? modelsOf(settings, harness) : [],
        efforts: [...EFFORTS],
        permissions: offeredPermissions(adapter, ownValue(settings.harness_modes, harness) ?? []),
        ...(canBlockWrites() ? { projectOnly: true } : {}),
        capabilities: (Object.keys(GROUPS) as Group[]).filter((group) => allows(adapter.capabilities, group)),
        steering: adapter.steering,
        steeringInterruptsTools: adapter.steeringInterruptsTools,
        steeringAcceptsAttachments: adapter.steeringAcceptsAttachments,
        ...(steeringReason === null ? {} : { steeringReason }),
        ...(this.isSignedOut(harness) ? { signedOut: true } : {}),
        commands: ownValue(settings.harness_commands, harness) ?? [],
      };
    });
  }

  /** Tell every client the agents' current state, without looking up their programs again. */
  #publishState(): void {
    if (this.#known.length === 0) return;
    const settings = this.#needs.settings.current;
    this.#known = this.#known.map((info) => ({
      ...this.#withSignIn(info),
      checking: this.#probing.has(info.harness),
      modelsError: this.#lookupErrors.get(info.harness) ?? null,
      models: info.problem === null ? modelsOf(settings, info.harness) : [],
    }));
    this.#needs.publish({ type: "harnesses", harnesses: [...this.#known] });
  }

  /** Whether an agent is known signed out: the last recorded sign-in reading says authenticated === false. An agent that runs
   * without a sign-in never is, whatever its status says. */
  isSignedOut(harness: Harness): boolean {
    const adapter = this.#needs.adapters.find((known) => known.harness === harness);
    if (adapter === undefined || adapter.signIn.optional === true) return false;
    return this.#needs.signIn.last(harness).authenticated === false;
  }

  /** The info with its signed-out mark as the latest reading says now. */
  #withSignIn(info: HarnessInfo): HarnessInfo {
    const signedOut = this.isSignedOut(info.harness);
    if (signedOut === (info.signedOut === true)) return info;
    const next = { ...info };
    if (signedOut) next.signedOut = true;
    else delete next.signedOut;
    return next;
  }

  /** Tell every client the agents' signed-out marks as they stand now, when any changed. */
  #publishSignIn(): void {
    if (this.#known.length === 0) return;
    const mapped = this.#known.map((info) => this.#withSignIn(info));
    if (mapped.every((info, at) => info === this.#known[at])) return;
    this.#known = mapped;
    this.#needs.publish({ type: "harnesses", harnesses: [...mapped] });
  }

  /**
   * A session, request or model lookup was turned away for authentication: drop the cached reading, read the sign-in
   * again and republish. signedOut follows what the CLI says now — an MCP server's 401 changes nothing, and only a
   * reading that says signed out blocks.
   */
  recheckSignIn(harness: Harness): void {
    const adapter = this.#needs.adapters.find((known) => known.harness === harness);
    if (adapter === undefined) return;
    this.#needs.fork(
      Effect.gen({ self: this }, function* () {
        this.#needs.signIn.forget(harness);
        yield* this.#needs.signIn.reading(adapter);
        this.#publishSignIn();
      }),
    );
  }

  /**
   * Refuse new work for an agent whose latest reading says signed out, with its sign-in hint: before refusing, its
   * sign-in is read once more, since the user may have signed in outside m4code. A reading that says nothing never
   * blocks.
   */
  refuseSignedOut(harness: Harness): Effect.Effect<void, RpcError> {
    return Effect.gen({ self: this }, function* () {
      const adapter = this.#needs.adapters.find((known) => known.harness === harness);
      if (adapter === undefined || !this.isSignedOut(harness)) return;
      this.#needs.signIn.forget(harness);
      yield* this.#needs.signIn.reading(adapter);
      this.#publishSignIn();
      if (this.isSignedOut(harness)) return yield* refuse("unauthorized", adapter.signIn.sessionHint);
    });
  }

  /** Look again and tell every client, in the background. */
  refresh(): void {
    this.#needs.fork(this.refreshed);
  }

  /** Look again, tell every client, and answer what was found: for a caller that shows it at once. */
  get refreshed(): Effect.Effect<readonly HarnessInfo[]> {
    return Effect.map(this.look, (fresh) => {
      this.#known = fresh;
      this.#needs.publish({ type: "harnesses", harnesses: [...fresh] });
      return fresh;
    });
  }

  /** Ask every enabled agent for its models and permission modes, in the background: a session reports them only once one
   * runs, and the model picker needs them before that. */
  refreshModels(): void {
    for (const harness of enabledHarnessesList(this.#needs.settings.current)) this.#recheck(harness, true);
  }

  #enabled(harness: Harness): boolean {
    return enabledHarnessesList(this.#needs.settings.current).includes(harness);
  }

  /** Ask for an agent's models when its page is opened, in the background, at most once a minute. A scheduled retry keeps
   * its own growing pause. */
  refreshModelsIfStale(harness: Harness): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const now = yield* Clock.currentTimeMillis;
      const adapter = this.#needs.adapters.find((known) => known.harness === harness);
      if (adapter === undefined || !this.#enabled(harness) || this.#probing.has(harness) || this.#retryAt.has(harness)) return;
      const last = this.#pageTriggered.get(harness);
      if (last !== undefined && now - last < PAGE_COOLDOWN_MS) return;
      this.#pageTriggered.set(harness, now);
      this.#recheck(harness, false);
    });
  }

  /** Ask for an agent's models after its sign-in changed, even within a page's minute. A lookup still running gets one
   * more started after it, since it may have asked with the old sign-in. */
  refreshModelsOnAuthChange(harness: Harness): Effect.Effect<void> {
    return Effect.sync(() => {
      if (!this.#enabled(harness)) return;
      if (this.#probing.has(harness)) {
        this.#againAfterLookup.add(harness);
        return;
      }
      this.#recheck(harness, true);
    });
  }

  /** Ask for an agent's models now, cancelling any waiting retry and its growing pause. */
  refreshModelsOf(harness: Harness): void {
    this.#recheck(harness, true);
  }

  #clearRetry(harness: Harness): void {
    this.#retryAt.delete(harness);
    this.#retryToken.set(harness, (this.#retryToken.get(harness) ?? 0) + 1);
  }

  #recheck(harness: Harness, reset: boolean): void {
    const adapter = this.#needs.adapters.find((known) => known.harness === harness);
    if (adapter === undefined || !this.#enabled(harness)) return;
    if (this.#probing.has(harness)) return;
    if (!reset && this.#retryAt.has(harness)) return;
    if (reset) {
      this.#clearRetry(harness);
      this.#failures.delete(harness);
    }
    this.#probeModel(harness, adapter);
  }

  #probeModel(harness: Harness, adapter: Adapter): void {
    if (this.#probing.has(harness)) return;
    this.#lookupErrors.delete(harness);
    this.#probing.add(harness);
    this.#publishState();
    this.#needs.fork(
      this.#needs.probe(adapter).pipe(
        Effect.matchEffect({
          onSuccess: (catalog) => this.#found(harness, catalog),
          onFailure: (error) => this.#notFound(harness, adapter, error),
        }),
        Effect.ensuring(Effect.sync(() => void this.#probing.delete(harness))),
        Effect.andThen(this.refreshed),
        Effect.andThen(
          Effect.sync(() => {
            if (this.#againAfterLookup.delete(harness) && this.#enabled(harness)) this.#recheck(harness, true);
          }),
        ),
      ),
    );
  }

  #found(harness: Harness, catalog: HarnessCatalog): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.#lookupErrors.delete(harness);
      this.#failures.delete(harness);
      this.#clearRetry(harness);
      const refused = this.#needs.settings.edit((settings) => {
        setHarnessModels(settings, harness, [...catalog.models]);
        setHarnessModes(settings, harness, catalog.modes.map(([id, name]) => [id, name]));
      });
      if (refused === null) return Effect.void;
      return Effect.logWarning("the models a harness listed were not saved", { harness, why: refused.message });
    });
  }

  #notFound(harness: Harness, adapter: Adapter, error: Failure): Effect.Effect<void> {
    const attempt = this.#failures.get(harness) ?? 0;
    return Effect.gen({ self: this }, function* () {
      this.#lookupErrors.set(harness, error.message);
      yield* Effect.logWarning("a harness did not list its models", { harness, why: error.message, attempt });
      if (this.#needs.fakeAgent) return;
      // Non-transient local state (not installed or not signed in) is re-checked on install, sign-in or doctor.
      if (error.message === adapter.signIn.runHint) {
        this.recheckSignIn(harness);
        return;
      }
      const missing = yield* Effect.match(adapter.server, { onFailure: () => true, onSuccess: () => false });
      if (missing) return;
      this.#failures.set(harness, attempt + 1);
      const delay = retryWait(attempt);
      const token = (this.#retryToken.get(harness) ?? 0) + 1;
      this.#retryToken.set(harness, token);
      this.#retryAt.set(harness, (yield* Clock.currentTimeMillis) + delay);
      this.#needs.fork(
        Effect.andThen(Effect.sleep(delay), Effect.sync(() => this.#retry(harness, token))),
      );
    });
  }

  #retry(harness: Harness, token: number): void {
    if (this.#retryToken.get(harness) !== token) return;
    if (this.#probing.has(harness)) return;
    this.#retryAt.delete(harness);
    const adapter = this.#needs.adapters.find((known) => known.harness === harness);
    if (adapter === undefined || !this.#enabled(harness) || !this.#lookupErrors.has(harness)) return;
    this.#probeModel(harness, adapter);
  }

  /** The models of every enabled agent that can run. */
  get models(): Effect.Effect<readonly CatalogModel[]> {
    return Effect.map(this.list, (agents) => {
      const ready = agents.filter(canRun).map((info) => info.harness);
      return aggregatedModelsFor(this.#needs.settings.current, ready);
    });
  }
}

/** Whether an agent can take new work: enabled, able to run, and signed in. */
export const canRun = (info: HarnessInfo): boolean => info.enabled && info.problem === null && info.signedOut !== true;

function modelsOf(settings: Settings, harness: Harness): HarnessInfo["models"] {
  const known = harnessModels(settings, harness);
  return (
    aggregatedModelsFor(settings, [harness])
      // A catalog saved before `default` was left out of it may still hold that entry.
      .filter((model) => model.id !== "default")
      .map(({ id, name }) => {
        const efforts = known.find((model) => model.id === id)?.efforts ?? null;
        return efforts === null ? { id, name } : { efforts, id, name };
      })
  );
}

function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
