/**
 * OpenCode Go's 5-hour, weekly and monthly limits, asked of OpenCode with the sign-in OpenCode already holds: an API
 * key, or the access token of an OpenCode account. The secret is read for the one request and goes nowhere else: not to
 * another host, a redirect, a log or an error's words.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, count, text } from "../../base/json.ts";
import { VERSION } from "../../base/version.ts";
import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { now } from "../../store/store.ts";
import type { Pool } from "../limits/pool.ts";
import { parseRfc3339 } from "../limits/rfc3339.ts";

const ORIGIN = "https://opencode.ai";
/** The models that spend from the Go allowance. OpenCode's other providers, its free models among them, do not. */
const GO_MODELS = "opencode-go/";
const PROVIDERS = ["opencode-go", "opencode"] as const;

interface SignIn {
  readonly token: string;
  /** The workspace an account's token is for. */
  readonly workspace: string | null;
}

const EXPIRED = "OpenCode's sign-in has expired; OpenCode renews it when it next runs";

function parsed(value: unknown): unknown {
  try {
    return JSON.parse(String(value)) as unknown;
  } catch {
    return null;
  }
}

/** An account signed in to another console than opencode.ai's keeps its token to that one. */
function onOpenCode(server: string | null): boolean {
  if (server === null) return true;
  const url = URL.parse(server);
  return url?.origin === ORIGIN || url?.origin === "https://console.opencode.ai";
}

/** One stored credential as a sign-in, `"expired"`, or null when it is none that opencode.ai takes. */
function signInOf(credential: unknown): SignIn | "expired" | null {
  const type = text(at(credential, "type"));
  if (type === "key" || type === "api") {
    const key = text(at(credential, "key"));
    return key ? { token: key, workspace: null } : null;
  }
  if (type !== "oauth" || !onOpenCode(text(at(credential, "metadata", "server")))) return null;
  const token = text(at(credential, "access"));
  if (!token) return null;
  // Renewing it is OpenCode's to do: the refresh token works once, so using it here would sign OpenCode out.
  const expires = count(at(credential, "expires")) ?? 0;
  if (expires !== 0 && expires <= Date.now()) return "expired";
  return { token, workspace: text(at(credential, "metadata", "orgID")) };
}

/** OpenCode 2's credentials, the one in use for each provider; null when it keeps none in its database. */
function stored(path: string): Map<string, unknown> | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get() === undefined) return null;
    const rows = db.prepare("SELECT integration_id, value FROM credential ORDER BY active DESC, time_created DESC").all();
    if (rows.length === 0) return null;
    const found = new Map<string, unknown>();
    for (const row of rows) {
      const provider = String(row["integration_id"]);
      if (!found.has(provider)) found.set(provider, parsed(row["value"]));
    }
    return found;
  } finally {
    db.close();
  }
}

/** OpenCode 1's `auth.json`. */
function filed(path: string): Map<string, unknown> {
  if (!existsSync(path)) return new Map();
  const file = parsed(readFileSync(path, "utf8"));
  return new Map(PROVIDERS.map((provider) => [provider, at(file, provider)]));
}

/** The sign-in OpenCode would use for Go: its Go key, else its OpenCode one. */
function signIn(): SignIn | "expired" | null {
  const folder = join(process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share"), "opencode");
  const credentials = stored(join(folder, "opencode.db")) ?? filed(join(folder, "auth.json"));
  for (const provider of PROVIDERS) {
    const found = signInOf(credentials.get(provider));
    if (found !== null) return found;
  }
  const key = process.env["OPENCODE_API_KEY"];
  return key ? { token: key, workspace: null } : null;
}

/**
 * How long the month ending at `resetsAt` (milliseconds) is. Go's month runs from the day the plan was bought to that
 * day next month, or the month's last day when it is shorter. So the start follows from the reset, except for a reset
 * on the last day of a month shorter than 31 days, which several buying days share: null then.
 */
export function monthMinutes(resetsAt: number): number | null {
  const reset = new Date(resetsAt);
  const [year, month, day] = [reset.getUTCFullYear(), reset.getUTCMonth(), reset.getUTCDate()];
  const last = (of: number) => new Date(Date.UTC(year, of + 1, 0)).getUTCDate();
  if (day === last(month) && day < 31) return null;
  const start = new Date(resetsAt);
  start.setUTCFullYear(year, month - 1, Math.min(day, last(month - 1)));
  return Math.round((resetsAt - start.getTime()) / 60_000);
}

/** `{"usage": {"rolling": {"status": "ok", "percent": 30, "resetsAt": "…"}, "weekly": {…}, "monthly": {…}}}` */
export function parseGoUsage(body: string, seenAt: number): Pool | null {
  const value = parsed(body);
  const meter = (key: string): RateLimit | null => {
    const found = at(value, "usage", key);
    const percent = at(found, "percent");
    if (typeof percent !== "number") return null;
    const full = text(at(found, "status")) === "rate-limited";
    return {
      utilization: full ? 1 : Math.fround(Math.min(Math.max(percent / 100, 0), 1)),
      resets_at: parseRfc3339(at(found, "resetsAt")),
      seen_at: seenAt,
    };
  };
  const month = meter("monthly");
  const usage: UsageLimits = {
    five_hour: meter("rolling"),
    seven_day: meter("weekly"),
    subscription_month: month && { ...month, minutes: month.resets_at === null ? null : monthMinutes(month.resets_at * 1000) },
  };
  return Object.values(usage).every((limit) => limit === null) ? null : { name: "OpenCode Go", models: GO_MODELS, usage };
}

/**
 * One request to OpenCode, which spends no tokens. No sign-in, and one OpenCode turns down (401) or that has no Go plan
 * (403), answer with no limits at all. Errors are worded here, never taken from what threw: that may quote the request.
 */
export const goLimits = (request: typeof fetch = fetch): Effect.Effect<readonly Pool[], Failure> =>
  Effect.gen(function* () {
    const found = yield* Effect.try({ try: signIn, catch: () => failure("could not read OpenCode's sign-in") });
    if (found === null) return [];
    if (found === "expired") return yield* failure(EXPIRED);
    const { status, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await request(`${ORIGIN}/inference/go/v1/usage`, {
          // A redirect would carry the workspace, and maybe the token, somewhere else.
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          headers: {
            Authorization: `Bearer ${found.token}`,
            "User-Agent": `m4code/${VERSION}`,
            ...(found.workspace === null ? {} : { "x-opencode-org-id": found.workspace }),
          },
        });
        return { status: response.status, body: await response.text() };
      },
      catch: () => failure("could not reach OpenCode"),
    });
    if (status === 401 || status === 403) return [];
    if (status < 200 || status > 299) return yield* failure(`OpenCode answered ${status}`);
    const pool = parseGoUsage(body, now());
    return pool === null ? yield* failure("unreadable usage answer") : [pool];
  });
