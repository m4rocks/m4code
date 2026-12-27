/**
 * Mistral Vibe's sign-in state, asked of `vibe-acp` itself over ACP: vibe has no command that answers whether it is
 * signed in without asking the user. The `_auth/status` call is shared with the usage reading, which asks the same
 * server.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Option } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { isObject } from "../../base/json.ts";
import { type Connection, launch } from "../acp/connection.ts";
import { initializeParams } from "../acp/messages.ts";
import { AUTH_UNKNOWN, type AuthReading, type Provider } from "../adapter.ts";
import { agentEnv, locate } from "../subagents.ts";
import { LAUNCH_ENV } from "./env.ts";

/** Stop waiting before the host's own timeouts fire. */
const TIMEOUT_SECS = 18;

export const asFailure = (error: { readonly _tag: string; readonly message: string }): Failure =>
  error._tag === "Failure" ? (error as Failure) : failure(error.message, error);

/** The `_auth/status` answer of a live vibe-acp connection, as m4code's sign-in reading: unknown when it cannot ask. */
export const authStatusOf = (connection: Connection): Effect.Effect<AuthReading> =>
  Effect.map(
    connection.request("_auth/status", {}).pipe(Effect.orElseSucceed(() => null)),
    (auth): AuthReading =>
      isObject(auth) && typeof auth["authenticated"] === "boolean" ? { authenticated: auth["authenticated"], account: null } : AUTH_UNKNOWN,
  );

/**
 * Vibe's sign-in state, read through a short-lived `vibe-acp` that is ended again. A read that cannot be had (no
 * vibe-acp, no answer) says unknown, never signed out.
 */
export const vibeSignIn = (provider: Provider): Effect.Effect<AuthReading, Failure> =>
  Effect.gen(function* () {
    const program = yield* locate(provider);
    if (program === null) return AUTH_UNKNOWN;
    const cwd = mkdtempSync(join(tmpdir(), "m4code-vibe-auth-"));
    const env = yield* agentEnv(LAUNCH_ENV);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* launch({ program, args: [...provider.args], cwd, env }, () => {});
        yield* connection.request("initialize", initializeParams());
        return yield* authStatusOf(connection);
      }),
    ).pipe(
      Effect.mapError(asFailure),
      Effect.timeoutOption(`${TIMEOUT_SECS} seconds`),
      Effect.map(Option.getOrElse(() => AUTH_UNKNOWN)),
      Effect.orElseSucceed(() => AUTH_UNKNOWN),
      Effect.ensuring(
        Effect.sync(() => {
          try {
            rmSync(cwd, { recursive: true, force: true });
          } catch {
            // Windows can hold the folder briefly after child exit.
          }
        }),
      ),
    );
  });
