import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { UpdateActionResult, UpdateCommand, UpdateState, UpdateTarget } from "@/protocol/UpdateState";

import { refuse, type RpcError } from "../base/errors.ts";
import { isHarnessReadyToInstall, type HarnessUpdater } from "../harness/updates.ts";
import type { Host } from "../host.ts";
import type { PeerCalls } from "./host-methods.ts";
import { updateState, updateTarget } from "../peers/wire.ts";
import * as d from "../store/decode.ts";
import { harness as harnessName } from "../store/wire.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

/** Whether a host's update state has a downloaded build ready to install now or once idle. */
export const isReadyToInstall = (state: UpdateState): boolean =>
  state.canUpdate && state.availableVersion !== null && (state.status === "ready" || state.status === "error");

/** Whether a host's update state can take a check now: updatable and not already busy with one. */
export const isCheckable = (state: UpdateState): boolean =>
  state.canUpdate && state.status !== "checking" && state.status !== "installing" && state.status !== "waitingForIdle";

/** What an update action may name: one coding agent, or which of app and coding agents it covers — never both. */
export interface UpdateOptions {
  readonly harness?: Harness;
  readonly target?: UpdateTarget;
}

/** The selector of an update call, read once at the edge: `harness` and `target` are mutually exclusive. */
export const parseSelector = (params: unknown): Effect.Effect<UpdateOptions, RpcError> =>
  Effect.gen(function* () {
    const asked = yield* read(params, (p) => ({
      harness: d.maybe(p, "harness", harnessName),
      target: d.maybe(p, "target", updateTarget),
    }));
    if (asked.harness !== null && asked.target !== null) {
      return yield* refuse("bad_request", "Specify either harness or target, not both.");
    }
    return {
      ...(asked.harness !== null ? { harness: asked.harness } : {}),
      ...(asked.target !== null ? { target: asked.target } : {}),
    };
  });

/** One host's update dispatch, however the action was asked: `update.*` calls and relayed `/peer-update` calls. */
export type LocalExecutor = (action: UpdateCommand, options?: UpdateOptions) => Effect.Effect<UpdateState, RpcError>;

/**
 * Puts together this host's update dispatch. An app install asked together with harness installs is held while any
 * harness is installing, launching or waiting for idle, so the restart never lands mid-CLI-install; when every
 * harness has settled, the held install fires on its own. Nothing here blocks on an installer.
 */
export const createLocalExecutor = (host: Host, harnessUpdater: HarnessUpdater): LocalExecutor => {
  /** Set when an app install is held until every pending harness install settles. */
  let pendingAppInstall = false;
  harnessUpdater.onAllHarnessesSettled(() => {
    if (!pendingAppInstall) return;
    pendingAppInstall = false;
    if (isReadyToInstall(host.updates.state)) {
      host.fork(host.updates.command("install").pipe(Effect.catch(() => Effect.void)));
    }
  });

  const cancelDeferredHarnesses = (): void => {
    for (const entry of host.updates.state.harnesses ?? []) {
      if (entry.status === "waitingForIdle") harnessUpdater.cancel(entry.harness);
    }
  };

  return (action, options = {}) => {
    const { harness, target } = options;
    switch (action) {
      case "check": {
        if (harness !== undefined) return Effect.map(harnessUpdater.check(harness), () => host.updates.state);
        if (target === "harnesses") return Effect.map(harnessUpdater.check(), () => host.updates.state);
        if (target === "all") {
          // Both at once; an app check that fails says so afterwards, but never aborts the harness checks.
          return Effect.gen(function* () {
            const app = isCheckable(host.updates.state) ? Effect.result(host.updates.command("check")) : Effect.succeed(null);
            const [, appExit] = yield* Effect.all([harnessUpdater.check(), app], { concurrency: "unbounded" });
            if (appExit?._tag === "Failure") return yield* Effect.fail(appExit.failure);
            return host.updates.state;
          });
        }
        return host.updates.command("check");
      }
      case "install": {
        if (harness !== undefined) return Effect.map(harnessUpdater.install(harness), () => host.updates.state);
        if (target === "harnesses" || target === "all") {
          return Effect.gen(function* () {
            // Every ready harness is attempted on its own: one refusal never skips the others, and none of them
            // blocks the caller — each installer runs in the background or defers to idle.
            const ready = (host.updates.state.harnesses ?? []).filter(isHarnessReadyToInstall);
            yield* Effect.forEach(ready, (entry) => Effect.result(harnessUpdater.install(entry.harness)), { discard: true });
            if (target === "harnesses") return host.updates.state;
            if (!isReadyToInstall(host.updates.state)) return host.updates.state;
            // The app install is held while any harness install is pending, so the restart never lands mid-install.
            if (!harnessUpdater.hasPendingHarnesses()) return yield* host.updates.command("install");
            pendingAppInstall = true;
            // It may have settled between the check and the flag: then there is nothing left to wait for.
            if (!harnessUpdater.hasPendingHarnesses()) {
              pendingAppInstall = false;
              return yield* host.updates.command("install");
            }
            return host.updates.state;
          });
        }
        return host.updates.command("install");
      }
      case "cancel": {
        if (harness !== undefined) {
          return Effect.sync(() => {
            harnessUpdater.cancel(harness);
            return host.updates.state;
          });
        }
        if (target === "harnesses") {
          // Coding-agent cancels never touch the app, and never release a held app install.
          return Effect.sync(() => {
            cancelDeferredHarnesses();
            return host.updates.state;
          });
        }
        pendingAppInstall = false;
        if (target === "all") {
          return Effect.gen(function* () {
            cancelDeferredHarnesses();
            if (host.updates.state.status === "waitingForIdle") yield* host.updates.command("cancel");
            return host.updates.state;
          });
        }
        return host.updates.command("cancel");
      }
    }
  };
};

export interface UpdateNeeds {
  readonly peers: PeerCalls;
  readonly execute: LocalExecutor;
}

/** `update.*`: this host's app and coding-agent updates, reported by its desktop shell and driven from here or a linked peer. */
export const updateMethods =
  (host: Host, needs: UpdateNeeds): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      const { peers, execute } = needs;
      switch (method) {
        case "update.status":
          return host.updates.state;
        case "update.report": {
          // Only the local desktop shell, on the window's own token, reports update state; a paired device must not.
          if (client.identity.device !== null)
            return yield* refuse("forbidden", "Only the local desktop shell may report update state.");
          const { state, replyTo, replyError } = yield* read(params, (p) => ({
            state: d.required(p, "state", updateState),
            replyTo: d.maybe(p, "replyTo", d.string),
            replyError: d.maybe(p, "replyError", d.string),
          }));
          host.updates.report(client.connection, state, replyTo, replyError);
          return null;
        }
        case "update.check":
        case "update.install":
        case "update.cancel": {
          const action = method.slice("update.".length) as UpdateCommand;
          const hostId = yield* read(params, (p) => d.maybe(p, "hostId", d.string));
          const selector = yield* parseSelector(params);
          if (hostId === null || hostId === host.environmentId) return yield* execute(action, selector);
          return yield* peers.updatePeer(hostId, action, selector);
        }
        case "update.checkAll": {
          const selector = yield* parseSelector(params);
          const scoped = selector.harness !== undefined || selector.target === "harnesses" || selector.target === "all";
          const targets: [string, Effect.Effect<UpdateState, RpcError>][] = [];
          // Coding-agent checks need no desktop shell, so a headless host is asked too.
          if (scoped) targets.push([host.environmentId, execute("check", selector)]);
          else if (isCheckable(host.updates.state)) targets.push([host.environmentId, host.updates.command("check")]);
          for (const p of peers.list()) {
            if (!p.linked || !p.reachable) continue;
            if (scoped) {
              targets.push([p.hostId, peers.updatePeer(p.hostId, "check", selector)]);
            } else {
              // A peer whose last known state is mid-check, mid-install or waiting for idle is skipped; one with no
              // known state is asked, since it may be updatable.
              if (p.update != null && !isCheckable(p.update)) continue;
              targets.push([p.hostId, peers.updatePeer(p.hostId, "check")]);
            }
          }
          return yield* collect(targets, selector);
        }
        case "update.installAll": {
          const selector = yield* parseSelector(params);
          // Peers first, all dispatched and awaited before the local host is touched: the local install restarts this
          // host, and a peer must not be left waiting on a host that is going away.
          const remote: [string, Effect.Effect<UpdateState, RpcError>][] = [];
          for (const p of peers.list()) {
            if (!p.linked || !p.reachable) continue;
            const update = p.update;
            if (update === null || update === undefined) continue;
            if (!hasReadyTarget(update, selector)) continue;
            const options = selector.harness === undefined && selector.target === undefined ? undefined : selector;
            remote.push([p.hostId, peers.updatePeer(p.hostId, "install", options)]);
          }
          const peerResults = yield* collect(remote, selector);
          const local = host.updates.state;
          const localResult: [string, UpdateActionResult][] = hasReadyTarget(local, selector)
            ? [
                [
                  host.environmentId,
                  yield* Effect.match(execute("install", selector), {
                    onFailure: (error): UpdateActionResult => ({ ok: false, error: error.message }),
                    onSuccess: (state): UpdateActionResult => ({ ok: true, state }),
                  }),
                ],
              ]
            : [];
          return Object.fromEntries([...Object.entries(peerResults), ...localResult]);
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });

/** Whether a state has anything the selector would install: the named harness, the harnesses, the app, or both. */
const hasReadyTarget = (state: UpdateState, selector: UpdateOptions): boolean => {
  const harnesses = state.harnesses ?? [];
  if (selector.harness !== undefined) {
    return harnesses.some((entry) => entry.harness === selector.harness && isHarnessReadyToInstall(entry));
  }
  if (selector.target === "harnesses") return harnesses.some(isHarnessReadyToInstall);
  if (selector.target === "all") return isReadyToInstall(state) || harnesses.some(isHarnessReadyToInstall);
  return isReadyToInstall(state);
};

/**
 * The outcome of one target, judged strictly for what was asked: an app error never fails a coding-agent check, and
 * a failed harness check fails the result when a harness or the harnesses were requested.
 */
const resultOf = (
  id: string,
  exit: { _tag: "Success"; success: UpdateState } | { _tag: "Failure"; failure: RpcError },
  selector: UpdateOptions,
): [string, UpdateActionResult] => {
  if (exit._tag === "Failure") return [id, { ok: false, error: exit.failure.message }];
  const state = exit.success;
  const harnesses = state.harnesses ?? [];
  const appScoped = selector.harness === undefined && selector.target !== "harnesses";
  const relevant =
    selector.harness !== undefined
      ? harnesses.filter((entry) => entry.harness === selector.harness)
      : selector.target === "app" || selector.target === undefined
        ? []
        : harnesses;
  if (appScoped && state.status === "error") {
    return [id, { ok: false, error: state.error ?? "Update check failed." }];
  }
  const failed = relevant.find((entry) => entry.status === "error");
  if (failed !== undefined) {
    return [id, { ok: false, error: failed.error ?? "Update check failed." }];
  }
  return [id, { ok: true, state }];
};

const collect = (
  targets: readonly [string, Effect.Effect<UpdateState, RpcError>][],
  selector: UpdateOptions,
): Effect.Effect<Record<string, UpdateActionResult>> =>
  Effect.gen(function* () {
    const settled = yield* Effect.forEach(
      targets,
      ([id, effect]) => Effect.map(Effect.result(effect), (exit) => resultOf(id, exit, selector)),
      { concurrency: "unbounded" },
    );
    return Object.fromEntries(settled);
  });
