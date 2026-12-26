/**
 * Coding-agent CLI updates on this host: checking each installed CLI for a newer release, and installing one when that
 * harness has no busy session. The states live in the host's UpdateController; this drives them and runs the
 * installers, sharing the one Maintenance the harness pages use so their claims on a CLI exclude each other.
 */
import { Cause, Deferred, Effect, Option } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { HarnessUpdateState } from "@/protocol/UpdateState";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { run } from "../platform/command.ts";
import { loginPathEnv } from "../platform/find.ts";
import type { Adapter } from "./adapter.ts";
import { createMaintenance, homeFolder, type InstallPlan } from "./maintenance.ts";

export interface HarnessUpdaterNeeds {
  readonly maintenance: ReturnType<typeof createMaintenance>;
  readonly adapters: () => readonly Adapter[];
  readonly configured: (harness: Harness) => string | null;
  /** Open sessions of this harness that are working, starting or needing the user. */
  readonly busyCount: (harness: Harness) => number;
  readonly onChange: (entry: HarnessUpdateState) => void;
  readonly onRemoved: (harness: Harness) => void;
  readonly getState: (harness: Harness) => HarnessUpdateState | null;
  readonly refreshHarnesses: () => void;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  readonly runInstaller?: (program: string, args: readonly string[], cwd: string) => Effect.Effect<{ ok: boolean; output: string }>;
  readonly now?: () => number;
}

/**
 * Whether `latest` is a newer stable release than `current`; a prerelease on either side is not compared. The same rule
 * the client's updates page uses.
 */
export const newerStableVersion = (current: string, latest: string): boolean =>
  /^\d+\.\d+\.\d+$/.test(current) && /^\d+\.\d+\.\d+$/.test(latest) && latest.localeCompare(current, "en", { numeric: true }) > 0;

/** Whether a harness's state has an upgrade this host can install now or once its sessions are idle. */
export const isHarnessReadyToInstall = (entry: HarnessUpdateState | null | undefined): boolean =>
  entry != null &&
  entry.canUpdate &&
  entry.current !== null &&
  entry.latest !== null &&
  newerStableVersion(entry.current, entry.latest) &&
  (entry.status === "ready" || entry.status === "error");

/** How long an installer may run before it is killed. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Each of the installer's output streams keeps only this many tail bytes. */
const OUTPUT_TAIL = 8 * 1024;

/**
 * The default installer run: the platform's `run`, so stdin is ignored, a descendant holding the pipes is drained
 * rather than waited on for ever, and a timeout or interruption kills the whole tree. Output keeps only its tail.
 */
const spawnInstaller = (program: string, args: readonly string[], cwd: string): Effect.Effect<{ ok: boolean; output: string }> =>
  Effect.gen(function* () {
    const env = { ...(yield* loginPathEnv) };
    const out = yield* run(program, args, { cwd, env, maxOutputBytes: OUTPUT_TAIL }).pipe(
      Effect.timeoutOption(INSTALL_TIMEOUT_MS),
      Effect.result,
    );
    if (out._tag === "Failure") return { ok: false, output: out.failure.message };
    if (Option.isNone(out.success)) return { ok: false, output: "The installer did not finish in 10 minutes." };
    const { code, stdout, stderr } = out.success.value;
    return { ok: code === 0, output: `${stdout.toString("utf8")}\n${stderr}` };
  });

/** The last non-empty line of an installer's output, which is where installers put the reason. */
const lastLine = (output: string): string => {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1) ?? "";
};

/** Checking and installing the coding-agent CLIs of this host, one state per harness. */
export class HarnessUpdater {
  readonly #needs: HarnessUpdaterNeeds;
  readonly #runInstaller: (program: string, args: readonly string[], cwd: string) => Effect.Effect<{ ok: boolean; output: string }>;
  readonly #now: () => number;
  /** The in-flight check of each harness, so concurrent checks of one harness share one run. */
  readonly #checks = new Map<Harness, Deferred.Deferred<void, RpcError>>();
  /**
   * A generation per harness. Cancelling and every new install attempt bump it, so a check, an install plan or a
   * queued idle trigger that started before no longer writes or runs.
   */
  readonly #gen = new Map<Harness, number>();
  /** Harnesses with an install attempt being prepared or running; no second attempt may start for one. */
  readonly #launching = new Set<Harness>();
  /** Whether any harness was pending at the last look, so settles fire on the transition only. */
  #wasPending = false;
  /** The background installers still running, tracked for `whenSettled`. */
  readonly #tasks = new Set<Promise<void>>();
  /** Called whenever no harness is installing, launching or waiting for idle any more. */
  readonly #settledListeners = new Set<() => void>();

  constructor(needs: HarnessUpdaterNeeds) {
    this.#needs = needs;
    this.#runInstaller = needs.runInstaller ?? spawnInstaller;
    this.#now = needs.now ?? Date.now;
  }

  /** Resolves once every background installer started so far has ended; for deterministic tests. */
  whenSettled(): Promise<void> {
    const running = [...this.#tasks];
    if (running.length === 0) return Promise.resolve();
    return Promise.all(running).then(() => this.whenSettled());
  }

  /** Whether any harness is mid-install, having an install prepared, or waiting for idle. An app install must wait. */
  hasPendingHarnesses(): boolean {
    if (this.#launching.size > 0) return true;
    return this.#needs.adapters().some((adapter) => {
      const status = this.#needs.getState(adapter.harness)?.status;
      return status === "installing" || status === "waitingForIdle";
    });
  }

  /** Registers a callback fired whenever no harness is pending any more — finished, errored or cancelled. */
  onAllHarnessesSettled(fn: () => void): void {
    this.#settledListeners.add(fn);
  }

  /**
   * Checks one harness, or every harness when none is named. A harness mid-install, waiting for idle or having an
   * install prepared is left untouched; concurrent checks of one harness share the run; one broken CLI never aborts
   * the others.
   */
  check(harness?: Harness): Effect.Effect<void, RpcError> {
    if (harness !== undefined) return this.#checkOne(harness);
    return Effect.forEach(
      this.#needs.adapters(),
      (adapter) => this.#checkOne(adapter.harness).pipe(Effect.catch(() => Effect.void)),
      { concurrency: "unbounded", discard: true },
    );
  }

  /**
   * Installs or updates one harness's CLI, deferring to `waitingForIdle` while its sessions are busy. Returns as soon
   * as the install is started or deferred — the installer itself runs in the background.
   */
  install(harness: Harness): Effect.Effect<HarnessUpdateState, RpcError> {
    return Effect.gen({ self: this }, function* () {
      const current = this.#needs.getState(harness);
      // Idempotent: an install already running or waiting for idle is left as it is.
      if (current !== null && (current.status === "installing" || current.status === "waitingForIdle")) return current;
      // A new attempt invalidates any check or queued trigger that started before it.
      const gen = this.#bumpGeneration(harness);
      return yield* this.#beginInstall(harness, gen, false);
    });
  }

  /**
   * Cancels a deferred install: the generation bump invalidates any install plan still being made or idle trigger
   * still queued, and a `waitingForIdle` state reverts to ready or idle. Anything else is left as it is.
   */
  cancel(harness: Harness): HarnessUpdateState | null {
    this.#gen.set(harness, this.#generation(harness) + 1);
    this.#launching.delete(harness);
    const current = this.#needs.getState(harness);
    if (current === null || current.status !== "waitingForIdle") {
      this.#fireIfSettled();
      return current;
    }
    const hasUpgrade =
      current.current !== null && current.latest !== null && newerStableVersion(current.current, current.latest);
    const reverted: HarnessUpdateState = {
      ...current,
      status: hasUpgrade && current.canUpdate ? "ready" : "idle",
      waitingSessions: 0,
      error: null,
    };
    this.#emit(reverted);
    return this.#needs.getState(harness) ?? reverted;
  }

  /**
   * Called whenever a thread changed or left: a deferred install starts once its harness has no busy session, and the
   * waiting count follows the sessions that are still in the way.
   */
  onThreadsChanged(): void {
    for (const adapter of this.#needs.adapters()) {
      const harness = adapter.harness;
      const current = this.#needs.getState(harness);
      if (current?.status !== "waitingForIdle") continue;
      const busy = this.#needs.busyCount(harness);
      if (busy === 0) {
        // One launch per harness: a trigger already preparing an install owns it, so repeated events never stack.
        if (this.#launching.has(harness)) continue;
        const gen = this.#generation(harness);
        this.#markLaunching(harness);
        this.#forkTask(
          Effect.gen({ self: this }, function* () {
            const begun = yield* Effect.result(this.#beginInstall(harness, gen, true));
            if (begun._tag === "Failure") {
              const now = this.#needs.getState(harness);
              if (now?.status === "waitingForIdle") {
                this.#emit(this.#entry(harness, adapter, now, { status: "error", error: begun.failure.message, waitingSessions: 0 }));
              }
            }
          }).pipe(Effect.catchDefect(() => Effect.void)),
        );
      } else if (busy !== current.waitingSessions) {
        this.#emit({ ...current, waitingSessions: busy });
      }
    }
  }

  /** One harness's check, deduplicated against a check already running. */
  #checkOne(harness: Harness): Effect.Effect<void, RpcError> {
    return Effect.suspend(() => {
      const running = this.#checks.get(harness);
      if (running !== undefined) return Deferred.await(running);
      const current = this.#needs.getState(harness);
      // An install owns the state until it finishes: a check must not clobber it or join a stale one.
      if (current?.status === "installing" || current?.status === "waitingForIdle") return Effect.void;
      if (this.#launching.has(harness)) return Effect.void;
      const gen = this.#generation(harness);
      const deferred = Deferred.makeUnsafe<void, RpcError>();
      this.#checks.set(harness, deferred);
      // This fiber runs the check; concurrent callers wait on the deferred, which ends the same way.
      return Effect.onExit(this.#runCheck(harness, gen), (exit) =>
        Effect.sync(() => {
          this.#checks.delete(harness);
          Effect.runSync(Deferred.done(deferred, exit));
        }),
      );
    });
  }

  /** The check itself: mark checking, ask the CLI, and write what came back unless a newer operation took over. */
  #runCheck(harness: Harness, gen: number): Effect.Effect<void, RpcError> {
    return Effect.gen({ self: this }, function* () {
      const adapter = this.#adapter(harness);
      const before = this.#needs.getState(harness);
      this.#emit(this.#entry(harness, adapter, before, { status: "checking", waitingSessions: 0, error: null }));
      const checked = yield* Effect.result(this.#needs.maintenance.checkUpdate(adapter, this.#needs.configured(harness)));
      // A cancel or an install started while the CLI answered: that operation owns the state now.
      if (this.#generation(harness) !== gen) return;
      const during = this.#needs.getState(harness);
      if (during?.status === "installing" || during?.status === "waitingForIdle") {
        return checked._tag === "Failure" ? yield* Effect.fail(checked.failure) : undefined;
      }
      if (checked._tag === "Failure") {
        // A failed check keeps no stale `latest` that would look like a retryable install.
        this.#emit(
          this.#entry(harness, adapter, during, {
            status: "error",
            error: checked.failure.message,
            latest: null,
            checkedAt: this.#now(),
          }),
        );
        return yield* Effect.fail(checked.failure);
      }
      const result = checked.success;
      if (result === null) {
        // The CLI is not installed: whatever state it had is gone.
        this.#needs.onRemoved(harness);
        return;
      }
      const canUpdate = result.command !== null && !result.selfUpdates;
      const hasUpgrade = result.current !== null && result.latest !== null && newerStableVersion(result.current, result.latest);
      this.#emit({
        harness,
        name: adapter.name,
        current: result.current,
        latest: result.latest,
        canUpdate,
        selfUpdates: result.selfUpdates,
        status: hasUpgrade && canUpdate ? "ready" : "idle",
        waitingSessions: 0,
        error: null,
        checkedAt: this.#now(),
      });
    });
  }

  /**
   * One install attempt: validate the plan, verify the attempt was not cancelled or superseded while the plan was
   * made, defer while sessions are busy, otherwise claim the harness, count again, mark installing and run the
   * installer in the background. Also starts a deferred install once the harness is idle.
   */
  #beginInstall(harness: Harness, gen: number, deferred: boolean): Effect.Effect<HarnessUpdateState, RpcError> {
    return Effect.gen({ self: this }, function* () {
      this.#markLaunching(harness);
      const adapter = this.#adapter(harness);
      // Refused before any state changes, so a CLI the installer cannot reach fails with its own words.
      const plan = yield* this.#needs.maintenance.installPlan(adapter, this.#needs.configured(harness));
      // A cancel or a newer attempt invalidated this one while the plan was being made.
      if (this.#generation(harness) !== gen) return this.#abortLaunch(harness, adapter);
      const current = this.#needs.getState(harness);
      if (current?.status === "installing") return this.#abortLaunch(harness, adapter, current);
      // A deferred install runs only while its deferral stands: a cancel reverted it meanwhile.
      if (deferred && current?.status !== "waitingForIdle") return this.#abortLaunch(harness, adapter, current);
      // Never run a first-time install in the background, and never install without an upgrade to install.
      if (plan.fresh) return yield* refuse("unsupported", `Install ${adapter.name} from Settings -> Agents first.`);
      const hasUpgrade =
        current !== null && current.current !== null && current.latest !== null && newerStableVersion(current.current, current.latest);
      if (!hasUpgrade) {
        return yield* refuse("unsupported", `No update is available for ${adapter.name}. Check for updates first.`);
      }
      const busy = this.#needs.busyCount(harness);
      if (busy > 0) return this.#waitForIdle(harness, adapter, current, busy);
      const release = yield* this.#needs.maintenance.claim(adapter);
      // Sessions may have started since the first count: the claim is not a lock on them.
      const busyNow = this.#needs.busyCount(harness);
      if (busyNow > 0) {
        release();
        return this.#waitForIdle(harness, adapter, current, busyNow);
      }
      const installing = this.#entry(harness, adapter, current, { status: "installing", waitingSessions: 0, error: null });
      this.#emit(installing);
      // The claim is held across the installer AND the mandatory fresh recheck that follows it.
      const task = this.#installTask(harness, adapter, plan).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            release();
            this.#endAttempt(harness);
          }),
        ),
      );
      this.#forkTask(task);
      return this.#needs.getState(harness) ?? installing;
    }).pipe(Effect.onError(() => Effect.sync(() => this.#endLaunch(harness))));
  }

  #waitForIdle(harness: Harness, adapter: Adapter, current: HarnessUpdateState | null, busy: number): HarnessUpdateState {
    const waiting = this.#entry(harness, adapter, current, { status: "waitingForIdle", waitingSessions: busy, error: null });
    this.#emit(waiting);
    this.#endLaunch(harness);
    return this.#needs.getState(harness) ?? waiting;
  }

  /** Ends an attempt that produced no installer: the launch marker goes, and settles are announced. */
  #abortLaunch(harness: Harness, adapter: Adapter, current: HarnessUpdateState | null = this.#needs.getState(harness)): HarnessUpdateState {
    this.#endLaunch(harness);
    return current ?? this.#entry(harness, adapter, null, {});
  }

  /**
   * Runs the installer and turns the outcome into the harness's state, then — on success — runs the mandatory fresh
   * recheck while still holding the claim. Never fails: every ending is a state.
   */
  #installTask(harness: Harness, adapter: Adapter, plan: InstallPlan): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const exit = yield* Effect.exit(this.#runInstaller(plan.program, plan.args, homeFolder()));
      // Interrupted (the host ending, say): no state is written on the way out.
      if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) return;
      const current = this.#needs.getState(harness);
      if (exit._tag === "Success" && exit.value.ok) {
        yield* this.#needs.maintenance.reloadPath;
        this.#needs.maintenance.invalidate(harness);
        this.#needs.refreshHarnesses();
        yield* this.#recheck(harness, adapter);
        return;
      }
      const output = exit._tag === "Success" ? exit.value.output : messageOf(Cause.squash(exit.cause));
      const detail = lastLine(output) || "Installer exited with an error.";
      this.#emit(this.#entry(harness, adapter, current, { status: "error", error: detail, waitingSessions: 0 }));
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          const current = this.#needs.getState(harness);
          this.#emit(
            this.#entry(harness, adapter, current, {
              status: "error",
              error: messageOf(defect) || "Installer exited with an error.",
              waitingSessions: 0,
            }),
          );
        }),
      ),
    );
  }

  /**
   * The mandatory post-install recheck: a fresh `checkUpdate` run directly, never joining an older entry in
   * `#checks`, while the install's claim is still held and the state still says `installing`.
   */
  #recheck(harness: Harness, adapter: Adapter): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const checked = yield* Effect.result(this.#needs.maintenance.checkUpdate(adapter, this.#needs.configured(harness)));
      const current = this.#needs.getState(harness);
      if (checked._tag === "Failure") {
        this.#emit(
          this.#entry(harness, adapter, current, {
            status: "error",
            error: checked.failure.message,
            latest: null,
            checkedAt: this.#now(),
          }),
        );
        return;
      }
      const result = checked.success;
      if (result === null) {
        this.#needs.onRemoved(harness);
        return;
      }
      const canUpdate = result.command !== null && !result.selfUpdates;
      const hasUpgrade = result.current !== null && result.latest !== null && newerStableVersion(result.current, result.latest);
      this.#emit({
        harness,
        name: adapter.name,
        current: result.current,
        latest: result.latest,
        canUpdate,
        selfUpdates: result.selfUpdates,
        status: hasUpgrade && canUpdate ? "ready" : "idle",
        waitingSessions: 0,
        error: null,
        checkedAt: this.#now(),
      });
    });
  }

  /** Runs a background task on the host's runtime, tracked so `whenSettled` can await it. */
  #forkTask(task: Effect.Effect<void>): void {
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#tasks.add(done);
    this.#needs.fork(
      Effect.onExit(task, () =>
        Effect.sync(() => {
          this.#tasks.delete(done);
          settle();
        }),
      ),
    );
  }

  /** The entry for a transition, keeping what is already known about the CLI. */
  #entry(
    harness: Harness,
    adapter: Adapter,
    current: HarnessUpdateState | null,
    change: Partial<HarnessUpdateState>,
  ): HarnessUpdateState {
    return {
      harness,
      name: adapter.name,
      current: current?.current ?? null,
      latest: current?.latest ?? null,
      canUpdate: current?.canUpdate ?? false,
      selfUpdates: current?.selfUpdates ?? false,
      status: current?.status ?? "idle",
      waitingSessions: current?.waitingSessions ?? 0,
      error: current?.error ?? null,
      checkedAt: current?.checkedAt ?? null,
      ...change,
    };
  }

  #emit(entry: HarnessUpdateState): void {
    this.#needs.onChange(entry);
    this.#fireIfSettled();
  }

  /** Clears the launch marker of an attempt that produced no running installer. */
  #endLaunch(harness: Harness): void {
    this.#launching.delete(harness);
    this.#fireIfSettled();
  }

  /** Clears everything an installer held: the claim's launch marker and any stale check entry. */
  #endAttempt(harness: Harness): void {
    this.#launching.delete(harness);
    this.#checks.delete(harness);
    this.#fireIfSettled();
  }

  /** Marks a harness as having an install attempt under way, so settles fire only on the transition out of pending. */
  #markLaunching(harness: Harness): void {
    this.#launching.add(harness);
    this.#wasPending = true;
  }

  /** Fires the settled listeners on the transition to no harness being pending any more. */
  #fireIfSettled(): void {
    if (this.hasPendingHarnesses()) {
      this.#wasPending = true;
      return;
    }
    if (!this.#wasPending) return;
    this.#wasPending = false;
    for (const fn of this.#settledListeners) fn();
  }

  #generation(harness: Harness): number {
    return this.#gen.get(harness) ?? 0;
  }

  #bumpGeneration(harness: Harness): number {
    const next = this.#generation(harness) + 1;
    this.#gen.set(harness, next);
    return next;
  }

  #adapter(harness: Harness): Adapter {
    const found = this.#needs.adapters().find((adapter) => adapter.harness === harness);
    if (found === undefined) throw new Error(`There is no adapter for ${harness}.`);
    return found;
  }
}
