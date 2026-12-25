import { Clock, Effect } from "effect";

import type { Effort } from "@/protocol/Effort";
import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";

import type { Failure } from "../base/errors.ts";
import { retryWait } from "../base/retry.ts";
import type { Adapter, HarnessCatalog } from "../harness/adapter.ts";
import { allows, type Group, GROUPS } from "../harness/capabilities.ts";
import { offeredPermissions } from "../harness/permission.ts";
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
    return Effect.map(missing, (found) => {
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
        capabilities: (Object.keys(GROUPS) as Group[]).filter((group) => allows(adapter.capabilities, group)),
        steering: adapter.steering,
        steeringInterruptsTools: adapter.steeringInterruptsTools,
        steeringAcceptsAttachments: adapter.steeringAcceptsAttachments,
        ...(steeringReason === null ? {} : { steeringReason }),
        commands: ownValue(settings.harness_commands, harness) ?? [],
      };
    });
  }

  /** Tell every client the agents' current state, without looking up their programs again. */
  #publishState(): void {
    if (this.#known.length === 0) return;
    const settings = this.#needs.settings.current;
    this.#known = this.#known.map((info) => ({
      ...info,
      checking: this.#probing.has(info.harness),
      modelsError: this.#lookupErrors.get(info.harness) ?? null,
      models: info.problem === null ? modelsOf(settings, info.harness) : [],
    }));
    this.#needs.publish({ type: "harnesses", harnesses: [...this.#known] });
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
      if (error.message === adapter.signIn.runHint) return;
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
      const ready = agents.filter((info) => info.enabled && info.problem === null).map((info) => info.harness);
      return aggregatedModelsFor(this.#needs.settings.current, ready);
    });
  }
}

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
