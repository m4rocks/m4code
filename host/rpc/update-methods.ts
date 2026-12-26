import { Effect } from "effect";

import type { UpdateActionResult, UpdateCommand, UpdateState } from "@/protocol/UpdateState";

import { refuse, type RpcError } from "../base/errors.ts";
import type { Host } from "../host.ts";
import type { PeerCalls } from "./host-methods.ts";
import { updateState } from "../peers/wire.ts";
import * as d from "../store/decode.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

/** Whether a host's update state has a downloaded build ready to install now or once idle. */
export const isReadyToInstall = (state: UpdateState): boolean =>
  state.canUpdate && state.availableVersion !== null && (state.status === "ready" || state.status === "error");

/** Whether a host's update state can take a check now: updatable and not already busy with one. */
export const isCheckable = (state: UpdateState): boolean =>
  state.canUpdate && state.status !== "checking" && state.status !== "installing" && state.status !== "waitingForIdle";

/** `update.*`: this host's app updates, reported by its desktop shell and driven from here or a linked peer. */
export const updateMethods =
  (host: Host, peers: PeerCalls): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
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
          if (hostId === null || hostId === host.environmentId) return yield* host.updates.command(action);
          return yield* peers.updatePeer(hostId, action);
        }
        case "update.checkAll": {
          const targets: [string, Effect.Effect<UpdateState, RpcError>][] = [];
          if (isCheckable(host.updates.state)) targets.push([host.environmentId, host.updates.command("check")]);
          for (const p of peers.list()) {
            if (!p.linked || !p.reachable) continue;
            // A peer whose last known state is mid-check, mid-install or waiting for idle is skipped; one with no
            // known state is asked, since it may be updatable.
            if (p.update != null && !isCheckable(p.update)) continue;
            targets.push([p.hostId, peers.updatePeer(p.hostId, "check")]);
          }
          return yield* collect(targets);
        }
        case "update.installAll": {
          // Peers first, all dispatched and awaited before the local host is touched: the local install restarts this
          // host, and a peer must not be left waiting on a host that is going away.
          const remote: [string, Effect.Effect<UpdateState, RpcError>][] = [];
          for (const p of peers.list()) {
            if (!p.linked || !p.reachable) continue;
            const update = p.update;
            if (update === null || update === undefined || !isReadyToInstall(update)) continue;
            remote.push([p.hostId, peers.updatePeer(p.hostId, "install")]);
          }
          const peerResults = yield* collect(remote);
          const local = host.updates.state;
          const localResult: [string, UpdateActionResult][] = isReadyToInstall(local)
            ? [
                [
                  host.environmentId,
                  yield* Effect.match(host.updates.command("install"), {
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

/** The outcome of one target: a checked state that reports an error is a failed check, not a successful one. */
const resultOf = (id: string, exit: { _tag: "Success"; success: UpdateState } | { _tag: "Failure"; failure: RpcError }): [string, UpdateActionResult] => {
  if (exit._tag === "Failure") return [id, { ok: false, error: exit.failure.message }];
  const state = exit.success;
  if (state.status === "error") return [id, { ok: false, error: state.error ?? "Update check failed." }];
  return [id, { ok: true, state }];
};

const collect = (
  targets: readonly [string, Effect.Effect<UpdateState, RpcError>][],
): Effect.Effect<Record<string, UpdateActionResult>> =>
  Effect.gen(function* () {
    const settled = yield* Effect.forEach(
      targets,
      ([id, effect]) => Effect.map(Effect.result(effect), (exit) => resultOf(id, exit)),
      { concurrency: "unbounded" },
    );
    return Object.fromEntries(settled);
  });
