/**
 * Mistral Vibe's monthly and weekly plan limits, read through `vibe-acp`'s own `_account/read` extension method.
 * Vibe handles its own OIDC keyring/token refresh and tenant domains, and the read spends no tokens.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Option } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, isObject, list, text } from "../../base/json.ts";
import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { now } from "../../store/store.ts";
import { launch } from "../acp/connection.ts";
import { initializeParams } from "../acp/messages.ts";
import type { Provider } from "../adapter.ts";
import type { Pool } from "../limits/pool.ts";
import { monthMinutes, parseRfc3339 } from "../limits/rfc3339.ts";
import { agentEnv, locate } from "../subagents.ts";
import { LAUNCH_ENV } from "./env.ts";

/** Stop waiting before the host's 20 s usage refresh timeout fires. */
const TIMEOUT_SECS = 18;

const clampUtilization = (percent: number): number => Math.fround(Math.min(Math.max(percent / 100, 0), 1));

const asFailure = (error: { readonly _tag: string; readonly message: string }): Failure =>
  error._tag === "Failure" ? (error as Failure) : failure(error.message, error);

/**
 * Parses `vibe-acp`'s `_account/read` response into m4code's `UsageLimits`.
 * Returns null when the account has no Vibe plan budget (for example, API-key billing or signed out).
 */
export function parseVibeAccount(account: unknown, seenAt: number): UsageLimits | null {
  const budget = at(account, "budget");
  if (!isObject(budget)) return null;

  const monthPct = budget["usagePercentage"];
  const monthReset = parseRfc3339(budget["resetAt"]);
  const subscription_month =
    typeof monthPct === "number" && Number.isFinite(monthPct)
      ? {
          utilization: clampUtilization(monthPct),
          resets_at: monthReset,
          seen_at: seenAt,
          minutes: monthReset === null ? null : monthMinutes(monthReset * 1000),
        }
      : null;

  let seven_day: RateLimit | null = null;
  for (const win of list(budget["windows"])) {
    if (text(at(win, "name")) !== "week") continue;
    const pct = at(win, "usagePercentage");
    if (typeof pct !== "number" || !Number.isFinite(pct)) continue;
    seven_day = {
      utilization: clampUtilization(pct),
      resets_at: parseRfc3339(at(win, "resetsAt")),
      seen_at: seenAt,
    };
    break;
  }

  if (subscription_month === null && seven_day === null) return null;
  return { five_hour: null, seven_day, subscription_month };
}

/**
 * Reads Mistral Vibe's plan limits via a short-lived `vibe-acp` session, then deletes that session.
 * Returns `[]` when the user has no Vibe plan budget (API key or signed out).
 */
export const vibeLimits = (provider: Provider): Effect.Effect<readonly Pool[], Failure> =>
  Effect.gen(function* () {
    const program = yield* locate(provider);
    if (program === null) return [];
    const cwd = mkdtempSync(join(tmpdir(), "m4code-vibe-usage-"));
    const env = yield* agentEnv(LAUNCH_ENV);
    const read = Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* launch({ program, args: [...provider.args], cwd, env }, () => {});
        yield* connection.request("initialize", initializeParams());
        const auth = yield* connection.request("_auth/status", {}).pipe(Effect.orElseSucceed(() => null));
        if (isObject(auth) && auth["authenticated"] === false) return null;
        const created = yield* connection.request("session/new", { cwd, mcpServers: [] });
        const sessionId = text(at(created, "sessionId"));
        if (!sessionId) return yield* failure("vibe-acp did not return a session id");
        const account = yield* connection
          .request("_account/read", { sessionId })
          .pipe(
            Effect.ensuring(connection.request("session/delete", { sessionId }).pipe(Effect.ignore)),
            // An older vibe-acp without the method reads as no budget; any other failure is not evidence of one,
            // so it fails the read and the stored readings stay.
            Effect.catchTag("RequestError", (error) => (error.code === -32601 ? Effect.succeed(null) : Effect.fail(error))),
          );
        return account;
      }),
    ).pipe(
      Effect.mapError(asFailure),
      Effect.timeoutOption(`${TIMEOUT_SECS} seconds`),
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
    const done = yield* read;
    if (Option.isNone(done)) return yield* failure(`vibe-acp did not answer _account/read within ${TIMEOUT_SECS} seconds`);
    const usage = parseVibeAccount(done.value, now());
    return usage === null ? [] : [{ name: "Mistral Vibe", usage }];
  });
