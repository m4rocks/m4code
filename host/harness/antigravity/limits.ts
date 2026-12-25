/**
 * Antigravity's 5-hour and weekly limits, from the CLI's own `agy -p /usage --output-format json`. Since agy 1.1.11 the
 * CLI answers `/usage` itself, without a model turn, so a reading costs no tokens; it does ask Google's servers, so
 * m4code refreshes periodically and after turns. The JSON is agy's own and undocumented, so anything that doesn't
 * parse leaves the last reading in the sidebar.
 *
 * Antigravity splits its models into groups ("Gemini Models", "Claude and GPT models"), each with its own limits, so a
 * reading is one `Pool` per group.
 */
import { Effect, Option } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, list, text } from "../../base/json.ts";
import { startScoped } from "../../platform/command.ts";
import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { now } from "../../store/store.ts";
import type { Pool } from "../limits/pool.ts";
import { parseRfc3339 } from "../limits/rfc3339.ts";
import { agentEnv } from "../subagents.ts";

/** `/usage` answers in well under a second; a CLI that hangs (an update, a sign-in prompt) is stopped before the
 * host's 20 s usage refresh timeout fires. */
const TIMEOUT_SECS = 15;
/** More than any reading needs, so a runaway child can't fill memory. */
const OUTPUT_MAX = 1 << 20;
/** The first agy that answers `/usage` itself. An older one sends it to the model, which spends a turn every ask. */
const FIRST_WITH_USAGE = [1, 1, 11] as const;

/** How to run agy. `args` go before every command's own, which is for a test's stand-in. */
export interface Agy {
  readonly program: string;
  readonly args?: readonly string[];
}

/** Whether `agy args` exited successfully, and what it printed on `stream`. */
const agyRun = (agy: Agy, args: readonly string[], cwd: string, stream: "stdout" | "stderr") =>
  Effect.scoped(
    Effect.gen(function* () {
      // An update mid-read would leave the sidebar waiting; agy updates itself on its next interactive start.
      const env = yield* agentEnv([["AGY_CLI_DISABLE_AUTO_UPDATE", "true"]]);
      const child = yield* startScoped(agy.program, [...(agy.args ?? []), ...args], {
        cwd,
        env,
        stdio: ["ignore", stream === "stdout" ? "pipe" : "ignore", stream === "stderr" ? "pipe" : "ignore"],
      }).pipe(Effect.mapError((error) => failure(`agy could not start (${error.message})`, error)));
      const chunks: Buffer[] = [];
      let kept = 0;
      child[stream]?.on("data", (chunk: Buffer) => {
        if (kept >= OUTPUT_MAX) return;
        chunks.push(chunk.subarray(0, OUTPUT_MAX - kept));
        kept += chunk.length;
      });
      const code = yield* Effect.callback<number | null>((resume) => {
        child.once("close", (status) => resume(Effect.succeed(status)));
      }).pipe(Effect.timeoutOption(`${TIMEOUT_SECS} seconds`));
      if (Option.isNone(code)) return yield* failure(`agy didn't answer within ${TIMEOUT_SECS} seconds`);
      return { ok: code.value === 0, out: Buffer.concat(chunks).toString("utf8") };
    }),
  );

/** Whether `agy --version` (`1.5.12`) names a version that answers `/usage` itself. Anything unreadable doesn't. */
export function versionHasUsage(version: string): boolean {
  const parts = version.trim().replace(/^v+/, "").split(".");
  const numbers = parts.slice(0, 3).map((part) => (/^\d+$/.test(part) ? Number(part) : null));
  if (numbers.length < 3 || numbers.includes(null)) return false;
  for (const [index, least] of FIRST_WITH_USAGE.entries()) {
    if (numbers[index] !== least) return numbers[index]! > least;
  }
  return true;
}

/** Whether `agy help login` lists `--status`, which checks the sign-in and exits instead of starting one. */
export const loginHasStatus = (help: string): boolean => help.split("\n").some((line) => line.trimStart().startsWith("--status"));

/**
 * Whether this agy answers `/usage` itself and can say whether it is signed in without signing in. One whose `login`
 * lacks `--status` might take the flag as a plain `login` and open the browser, so it is never asked.
 */
const supportsUsage = (agy: Agy, cwd: string): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const version = (yield* agyRun(agy, ["--version"], cwd, "stdout")).out;
    if (!versionHasUsage(version)) {
      return yield* failure(
        `agy ${version.trim()} is older than ${FIRST_WITH_USAGE.join(".")}, which first answers /usage without the model`,
      );
    }
    // agy prints its help on stderr.
    if (!loginHasStatus((yield* agyRun(agy, ["help", "login"], cwd, "stderr")).out)) {
      return yield* failure(`agy ${version.trim()} can't report its sign-in without starting one`);
    }
  });

/**
 * The pools in agy's `/usage` JSON, each with the windows it reported, seen at `seenAt`. Null when the answer isn't a
 * `/usage` reading or holds no window: an older agy that sent `/usage` to the model answers with text instead.
 */
export function parseUsage(json: string, seenAt: number): Pool[] | null {
  let value: unknown;
  try {
    value = JSON.parse(json.trim());
  } catch {
    return null;
  }
  if (at(value, "command", "name") !== "usage") return null;
  const pools: Pool[] = [];
  for (const group of list(at(value, "command", "data", "groups"))) {
    let usage: UsageLimits = { five_hour: null, seven_day: null };
    for (const bucket of list(at(group, "buckets"))) {
      const left = at(bucket, "remaining_fraction");
      const limit: RateLimit = {
        // An unknown fraction stays unknown rather than reading as empty or full.
        utilization: typeof left === "number" && left >= 0 && left <= 1 ? Math.fround(1 - left) : null,
        resets_at: parseRfc3339(at(bucket, "reset_time")),
        seen_at: seenAt,
      };
      const window = at(bucket, "window");
      if (window === "5h") usage = { ...usage, five_hour: limit };
      else if (window === "weekly") usage = { ...usage, seven_day: limit };
    }
    const name = text(at(group, "name"))?.trim();
    if (name && (usage.five_hour !== null || usage.seven_day !== null)) pools.push({ name, usage });
  }
  return pools.length === 0 ? null : pools;
}

/** The executables whose version was new enough, so each refresh doesn't start an extra process. One that was too old
 * is asked again: agy updates itself in place. */
const versionOk = new Set<string>();

/**
 * Runs agy for its limits, once its version shows it answers `/usage` itself and it says it is signed in. A failure
 * says why there is no reading.
 *
 * Print mode that finds no sign-in does not fail: it starts Google's OAuth flow and opens the sign-in page in the
 * browser. The poll asks every few minutes, so without the sign-in check it opened that page again and again.
 */
export const readLimits = (agy: Agy, cwd: string): Effect.Effect<readonly Pool[], Failure> =>
  Effect.gen(function* () {
    const key = [agy.program, ...(agy.args ?? [])].join("\0");
    if (!versionOk.has(key)) {
      yield* supportsUsage(agy, cwd);
      versionOk.add(key);
    }
    if (!(yield* agyRun(agy, ["login", "--status"], cwd, "stdout")).ok) return yield* failure("Antigravity isn't signed in");
    const answer = yield* agyRun(agy, ["-p", "/usage", "--output-format", "json"], cwd, "stdout");
    const pools = parseUsage(answer.out, now());
    return pools === null ? yield* failure("agy's /usage gave no limits") : pools;
  });
