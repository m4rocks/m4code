import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { HarnessActionTerminal } from "@/protocol/HarnessActionTerminal";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { createMaintenance, homeFolder, type MaintenanceNeeds } from "../harness/maintenance.ts";
import { applyWrite, configOf, enableHarness, modelRows, storePicked } from "../harness/page.ts";
import type { Host } from "../host.ts";
import { isSharedSetting } from "../peers/sync.ts";
import type { Client } from "../server/client.ts";
import * as d from "../store/decode.ts";
import { executablePath, type Settings } from "../store/settings.ts";
import { harness as harnessName } from "../store/wire.ts";
import type { Terminals } from "../terminals/terminals.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

export interface HarnessNeeds extends MaintenanceNeeds {
  readonly terminals: Pick<Terminals, "openCommand">;
  /** The one maintenance this host shares with its harness updater, so their claims exclude each other; made here when not given. */
  readonly maintenance?: ReturnType<typeof createMaintenance>;
}

const asBad = (error: Failure): RpcError => refuse("bad_request", error.message);

/** `harness.*`: the settings page of each agent, and installing, updating and signing in to its CLI. */
export const harnessMethods = (host: Host, needs: HarnessNeeds): Area => {
  const maintenance =
    needs.maintenance ??
    createMaintenance({
      ...needs,
      onAuthChanged: (harness) => host.harnesses.refreshModelsOnAuthChange(harness),
    });

  const infoOf = (harness: Harness) =>
    Effect.map(host.harnesses.list, (known) => known.find((info) => info.harness === harness) ?? null);
  const configured = (harness: Harness) => executablePath(host.settings.current, harness);

  const save = (change: (after: Settings) => Effect.Effect<void, Failure>) =>
    Effect.gen(function* () {
      const before = host.settings.current;
      const after = structuredClone(before);
      yield* Effect.mapError(change(after), asBad);
      const refused = host.settings.save(before, after);
      if (refused !== null) return yield* asBad(refused);
    });

  const lookAgain = (): void => {
    host.harnesses.refresh();
    host.harnesses.refreshModels();
  };

  /** A CLI that this run installed is switched on; updating one leaves the switch as the user had it. */
  const installed = (harness: Harness): void => {
    const refused = host.settings.edit((settings) => void enableHarness(settings, harness));
    if (refused !== null) {
      host.fork(Effect.logWarning("installed harness could not be enabled automatically", { harness, why: refused.message }));
    }
  };

  /** Runs a setup command in a terminal of the caller's. `release` frees the harness when the command ends, and what
   * follows runs on its own: the terminal's exit is not held back by looking for programs again. */
  const inTerminal = (
    client: Client,
    harness: Harness,
    release: () => void,
    program: string,
    args: readonly string[],
    size: { readonly cols: number | null; readonly rows: number | null },
    after: (code: number | null) => Effect.Effect<void>,
  ) =>
    needs.terminals.openCommand(
      client,
      { cwd: homeFolder(), program, args, cols: size.cols ?? 100, rows: size.rows ?? 28 },
      (code) =>
        Effect.sync(() => {
          release();
          maintenance.invalidate(harness);
          host.fork(after(code));
        }),
      // A harness dialog keeps the old socket-bound life: it ends with its socket, and its exit fires once there.
      { detachable: false },
    );

  const size = (p: d.Fields) => ({ cols: d.maybe(p, "cols", d.u16), rows: d.maybe(p, "rows", d.u16) });

  return (client, method, params) =>
    Effect.gen(function* () {
      if (method === "harness.doctor") {
        maintenance.invalidate(null);
        yield* maintenance.reloadPath;
        const found = yield* host.harnesses.refreshed;
        host.harnesses.refreshModels();
        return [...found];
      }
      if (method === "harness.set") {
        const { harness, path, value } = yield* read(params, (p) => {
          if (!Object.hasOwn(p, "value")) throw new d.Invalid("missing field `value`");
          return { harness: d.required(p, "harness", harnessName), path: d.required(p, "path", d.string), value: p["value"] };
        });
        yield* save((after) => applyWrite(after, host.adapter, harness, path, value));
        if (isSharedSetting(path)) host.peers.schedulePush();
        // A harness switched on, or Claude Code found somewhere else, has models nobody has asked it for yet.
        if (path === "enabled_harnesses" || path === "claude_path") host.harnesses.refreshModels();
        if (path === "enabled_harnesses" || path === "custom_subagents") host.syncSkills(null);
        return null;
      }
      if (method === "harness.setModels") {
        const { harness, picked } = yield* read(params, (p) => ({
          harness: d.required(p, "harness", harnessName),
          picked: d.required(p, "picked", d.array(d.string)),
        }));
        yield* save((after) => Effect.sync(() => storePicked(after, harness, picked)));
        return null;
      }
      if (
        ![
          "harness.config",
          "harness.models",
          "harness.checkUpdate",
          "harness.install",
          "harness.signIn",
          "harness.signOut",
        ].includes(method)
      ) {
        return yield* refuse("unsupported", `${method} is not available yet.`);
      }
      const harness = yield* read(params, (p) => d.required(p, "harness", harnessName));
      const adapter = host.adapter(harness);
      switch (method) {
        case "harness.models": {
          const info = yield* infoOf(harness);
          return modelRows(host.settings.current, harness, info?.problem ?? null);
        }
        case "harness.config": {
          yield* infoOf(harness);
          const found = harness === "claude" ? yield* adapter.discover(configured(harness)) : null;
          const setup = yield* maintenance.setup(adapter, configured(harness));
          yield* host.harnesses.refreshModelsIfStale(harness);
          const info = yield* infoOf(harness);
          return configOf(host.settings.current, adapter, info?.problem ?? null, found, setup, {
            checking: info?.checking ?? false,
            modelsError: info?.modelsError ?? null,
          });
        }
        case "harness.checkUpdate":
          return yield* maintenance.checkUpdate(adapter, configured(harness));
        case "harness.install": {
          const asked = yield* read(params, size);
          const release = yield* maintenance.claim(adapter);
          return yield* Effect.gen(function* () {
            const plan = yield* maintenance.installPlan(adapter, configured(harness));
            const terminalId = yield* inTerminal(client, harness, release, plan.program, plan.args, asked, (code) =>
              Effect.gen(function* () {
                yield* maintenance.reloadPath;
                if (code === 0 && plan.fresh) installed(harness);
                lookAgain();
              }),
            );
            return { terminalId, command: plan.command } satisfies HarnessActionTerminal;
          }).pipe(Effect.onError(() => Effect.sync(release)));
        }
        case "harness.signIn": {
          const asked = yield* read(params, (p) => ({
            ...size(p),
            switchAccount: d.optional(p, "switchAccount", d.boolean, false),
          }));
          const { args, logoutArgs, program } = adapter.signIn;
          const release = yield* maintenance.claim(adapter);
          return yield* Effect.gen(function* () {
            const signOut = asked.switchAccount && logoutArgs.length > 0;
            const executable = yield* maintenance.prepareAuth(adapter, configured(harness), signOut);
            const terminalId = yield* inTerminal(client, harness, release, executable, args, asked, () => Effect.sync(lookAgain));
            return { terminalId, command: [program, ...args].join(" ") } satisfies HarnessActionTerminal;
          }).pipe(Effect.onError(() => Effect.sync(release)));
        }
        default: {
          if (adapter.signIn.logoutArgs.length === 0) {
            return yield* refuse("unsupported", `${adapter.name} does not support signing out from m4code.`);
          }
          const release = yield* maintenance.claim(adapter);
          yield* maintenance.prepareAuth(adapter, configured(harness), true).pipe(Effect.ensuring(Effect.sync(release)));
          lookAgain();
          return null;
        }
      }
    });
};
