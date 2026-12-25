/**
 * Asks a harness's ACP server which models and permission modes it offers this account, as a new session lists them.
 */
import { Deferred, Effect, Option, Semaphore } from "effect";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";

import { type Failure, failure } from "../base/errors.ts";
import { at, list, text } from "../base/json.ts";
import { VERSION } from "../base/version.ts";
import type { AgentModel } from "../store/settings.ts";
import { type Connection, launch } from "./acp/connection.ts";
import { type AgentError, authenticationRequired, errorDetail, type RequestError } from "./acp/errors.ts";
import type { Adapter, Environment, HarnessCatalog, Server } from "./adapter.ts";
import { type Ended, endOf, isEnd, STOPPED } from "./exit-reason.ts";
import { overrideServer, serverOf } from "./registry.ts";
import { agentEnv } from "./subagents.ts";
import { selectChoices } from "./thread/thread.ts";

/** How long the settings page waits for the agent's models; Codex's first run downloads codex-acp through npx. */
const MODELS_TIMEOUT_SECS = 60;

const locks = new Map<Harness, Semaphore.Semaphore>();

/**
 * One probe per harness at a time (model lookup, usage polling, sign-in status), so concurrent processes cannot race to
 * exchange the same rotating OAuth refresh token.
 */
export function probeLock(harness: Harness): Semaphore.Semaphore {
  let lock = locks.get(harness);
  if (lock === undefined) {
    lock = Effect.runSync(Semaphore.make(1));
    locks.set(harness, lock);
  }
  return lock;
}

/** Runs a lookup alone among those of its harness, or answers null at once when another one runs. */
export const alone = <A, E>(harness: Harness, read: Effect.Effect<A, E>): Effect.Effect<A | null, E> =>
  Effect.map(probeLock(harness).withPermitsIfAvailable(1)(read), Option.getOrNull);

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"] satisfies Effort[];
const efforts = (values: readonly unknown[]): Effort[] =>
  values.filter((value): value is Effort => typeof value === "string" && EFFORTS.includes(value));

/** The efforts of the model a session has selected, or null when it lists no options at all. */
function selectedEfforts(result: unknown): Effort[] | null {
  const options = at(result, "configOptions");
  if (!Array.isArray(options)) return null;
  const level = options.find((option) => at(option, "category") === "thought_level") as unknown;
  return efforts(selectChoices(level).map((choice) => at(choice, "value")));
}

/** The `[id, name]` of each entry that has an id. */
const named = (values: readonly unknown[], idKey: string): [string, string][] =>
  values.flatMap((value) => {
    const id = text(at(value, idKey));
    return id === null ? [] : [[id, text(at(value, "name")) ?? ""] as [string, string]];
  });

const initialize = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "m4code", version: VERSION },
};

/** Opens a session only to read its model picker and permission modes. */
const listCatalog = (adapter: Adapter, connection: Connection, cwd: string): Effect.Effect<HarnessCatalog, RequestError | Failure> =>
  Effect.gen(function* () {
    yield* connection.request("initialize", initialize);
    const meta = adapter.probeSessionMeta;
    const session = yield* connection.request("session/new", { cwd, mcpServers: [], ...(meta === null ? {} : { _meta: meta }) });
    const options = list(at(session, "configOptions"));
    const picker = options.find((option) => at(option, "category") === "model");
    const listed: AgentModel[] = named(selectChoices(picker), "value").map(([id, name]) => {
      // An agent may say which efforts each model takes without one being selected.
      const levels = at(
        selectChoices(picker).find((choice) => at(choice, "value") === id),
        "_meta",
        "thinking_levels",
      );
      return { efforts: Array.isArray(levels) ? efforts(levels) : null, id, name };
    });
    const real = listed.filter((model) => model.id !== "default");
    const models = real.length === 0 ? listed : real;

    const sessionId = text(at(session, "sessionId"));
    const pickerId = text(at(picker, "id"));
    if (sessionId !== null && pickerId !== null) {
      for (const model of models) {
        // Some CLIs save a selection to the user's config even for a disposable session.
        if (!adapter.probeEachModel) {
          if (at(picker, "currentValue") === model.id) model.efforts = selectedEfforts(session);
          continue;
        }
        const selected = yield* Effect.option(
          connection.request("session/set_config_option", { sessionId, configId: pickerId, value: model.id }),
        );
        if (Option.isSome(selected)) model.efforts = selectedEfforts(selected.value);
      }
    }

    let modes = named(list(at(session, "modes", "availableModes")), "id");
    if (modes.length === 0) modes = named(selectChoices(options.find((option) => at(option, "category") === "mode")), "value");

    // The models are known already, so a failed delete only leaves an empty session behind.
    if (adapter.deleteModelSession && sessionId !== null) {
      yield* Effect.ignore(connection.request("session/delete", { sessionId }));
    }
    return models.length === 0 ? yield* failure(`${adapter.serverName} listed no models`) : { models, modes };
  });

export interface ProbeOptions {
  readonly server: Server;
  readonly cwd: string;
  readonly env: Environment;
}

/** Runs the server, reads its catalog and ends it. Gives up after a minute, so a stalled download or an agent that
 * never answers can't leave the UI loading for good. */
export const probeServer = (adapter: Adapter, { server, cwd, env }: ProbeOptions): Effect.Effect<HarnessCatalog, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const name = adapter.serverName;
      const ended = yield* Deferred.make<Ended>();
      let refused: AgentError | null = null;
      const connection = yield* launch(
        { program: server.program, args: server.args, cwd, env: yield* agentEnv(env) },
        (event) => {
          if (event.type === "requestFailed") refused = event.error;
          if (isEnd(event)) Effect.runFork(Deferred.succeed(ended, event));
        },
      ).pipe(Effect.mapError((error) => failure(`${name} could not start (${error.message})`, error)));

      const why = (error: RequestError | Failure): Effect.Effect<never, Failure> =>
        Effect.gen(function* () {
          if (error._tag === "Failure") return yield* error;
          const answered = refused as AgentError | null;
          if (answered !== null) {
            if (authenticationRequired(answered)) return yield* failure(adapter.signIn.runHint);
            return yield* failure(`${name}: ${errorDetail(answered.message, answered.data)}`);
          }
          const early = `${name} exited before ${adapter.name} answered`;
          const end = error.message === STOPPED ? yield* endOf(ended) : null;
          const words = end === null ? "" : end.type === "processExited" ? end.message : end.reason;
          return yield* failure(words === "" ? early : `${early}: ${words}`);
        });

      const answer = yield* listCatalog(adapter, connection, cwd).pipe(
        Effect.catch(why),
        Effect.timeoutOption(`${MODELS_TIMEOUT_SECS} seconds`),
      );
      return Option.isSome(answer) ? answer.value : yield* failure(`${name} didn't answer within ${MODELS_TIMEOUT_SECS} seconds`);
    }),
  );

export interface ProbeNeeds {
  /** The folder the probe sessions open in: m4code's data folder. */
  readonly cwd: string;
  /** The executable Settings name for an adapter with `customPath`. */
  readonly configured: (adapter: Adapter) => string | null;
}

/** What the host's `probe` is: one at a time per harness, with what listing models needs in the environment. */
export const probe =
  (needs: ProbeNeeds) =>
  (adapter: Adapter): Effect.Effect<HarnessCatalog, Failure> =>
    probeLock(adapter.harness).withPermit(
      Effect.gen(function* () {
        const env =
          overrideServer() !== null
            ? []
            : yield* adapter.probeEnv(yield* adapter.discover(needs.configured(adapter)));
        return yield* probeServer(adapter, { server: yield* serverOf(adapter), cwd: needs.cwd, env });
      }),
    );
