/** The account's limits as Claude Code's own `/usage` reads them, with the sign-in Claude Code already holds. */
import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../../base/errors.ts";
import { at, text } from "../../base/json.ts";
import { run } from "../../platform/command.ts";
import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { now } from "../../store/store.ts";
import { parseRfc3339 } from "../limits/rfc3339.ts";
import { claudeHome } from "./costly.ts";

/** `{"five_hour": {"utilization": 37.0, "resets_at": "…"}, "seven_day": {…}}`: utilization is a percentage. */
export function parseLiveUsage(body: string, seenAt: number): UsageLimits | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  const window = (key: string): RateLimit | null => {
    const used = at(value, key, "utilization");
    if (typeof used !== "number") return null;
    return {
      utilization: Math.fround(Math.min(Math.max(used / 100, 0), 1)),
      resets_at: parseRfc3339(at(value, key, "resets_at")),
      seen_at: seenAt,
    };
  };
  const limits = { five_hour: window("five_hour"), seven_day: window("seven_day") };
  return limits.five_hour === null && limits.seven_day === null ? null : limits;
}

function tokenIn(credentials: string): string | null {
  try {
    return text(at(JSON.parse(credentials) as unknown, "claudeAiOauth", "accessToken")) || null;
  } catch {
    return null;
  }
}

/** The OAuth token Claude Code signed in with: its credentials file, or on macOS the keychain item it uses there. */
const accessToken: Effect.Effect<string | null> = Effect.suspend(() => {
  let saved: string | null = null;
  try {
    saved = tokenIn(readFileSync(join(claudeHome(), ".credentials.json"), "utf8"));
  } catch {
    // Not signed in through the file.
  }
  if (saved !== null || process.platform !== "darwin") return Effect.succeed(saved);
  return run("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]).pipe(
    Effect.map((done) => (done.code === 0 ? tokenIn(done.stdout.toString("utf8").trim()) : null)),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * One request to Anthropic. It spends no tokens and starts no process, and is current even when no session has run
 * lately. Fails when there is no sign-in to use or the answer is unreadable.
 */
export const liveLimits = (request: typeof fetch = fetch): Effect.Effect<UsageLimits, Failure> =>
  Effect.gen(function* () {
    const token = yield* accessToken;
    if (token === null) return yield* failure("no Claude Code sign-in to read the usage with");
    const { status, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await request("https://api.anthropic.com/api/oauth/usage", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          headers: {
            Authorization: `Bearer ${token}`,
            "anthropic-beta": "oauth-2025-04-20",
            // Anthropic answers this endpoint only for Claude Code's own client name; m4code reads it on Claude
            // Code's sign-in.
            "User-Agent": "claude-code/2.1.0 (m4code)",
          },
        });
        return { status: response.status, body: await response.text() };
      },
      catch: (error) => failure(`could not reach Anthropic: ${messageOf(error)}`, error),
    });
    if (status < 200 || status > 299) return yield* failure(`Anthropic answered ${status} ${STATUS_CODES[status] ?? ""}`.trim());
    const limits = parseLiveUsage(body, now());
    return limits === null ? yield* failure("unreadable usage answer") : limits;
  });
