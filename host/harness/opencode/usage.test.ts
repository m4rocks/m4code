import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";

import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetDeadline } from "../../jobs.ts";
import { closeTestHosts, testHost } from "../../test-host.ts";
import { usageLimitMessage } from "../limits/message.ts";
import { RunwayTracker } from "../limits/runway.ts";
import { scratch } from "../test-kit.ts";
import { opencode } from "./adapter.ts";
import { goLimits, monthMinutes } from "./usage.ts";

const folder = scratch("opencode-go");
const SECRET = "sk-fake-go-secret";
const HOUR = 3_600_000;

interface Asked {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}
const asked: Asked[] = [];
let answer: (response: ServerResponse) => void;

/** A server that stands in for opencode.ai. */
const listen = async (handle: (headers: IncomingHttpHeaders, url: string, response: ServerResponse) => void) => {
  const server = createServer((request, response) => handle(request.headers, request.url ?? "", response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { at: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`, close: () => server.close() };
};

let here: Awaited<ReturnType<typeof listen>>;
/** Sends what was meant for opencode.ai to the stand-in, keeping how it was to be sent. */
const toStandIn = ((url: string, init: RequestInit) => {
  expect(new URL(url).origin).toBe("https://opencode.ai");
  return fetch(here.at + new URL(url).pathname, init);
}) as typeof fetch;

beforeAll(async () => {
  here = await listen((headers, url, response) => {
    asked.push({ url, headers });
    answer(response);
  });
});
afterAll(() => here.close());

const json = (status: number, body: unknown) => (response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};
const meter = (percent: number, resetsAt: number, status = "ok") => ({ status, percent, resetsAt: new Date(resetsAt).toISOString() });
const usage = (rolling = 30, weekly = 100, monthly = 50) => ({
  usage: {
    rolling: meter(rolling, Date.now() + HOUR),
    // Said to be full, whatever the rounded share says.
    weekly: weekly >= 100 ? meter(99, Date.now() + 40 * HOUR, "rate-limited") : meter(weekly, Date.now() + 40 * HOUR),
    monthly: meter(monthly, Date.UTC(2099, 0, 15)),
  },
});

let data: string;
let count = 0;
beforeEach(() => {
  asked.length = 0;
  answer = json(200, usage());
  data = folder(`data-${count++}`);
  mkdirSync(join(data, "opencode"), { recursive: true });
  vi.stubEnv("XDG_DATA_HOME", data);
  vi.stubEnv("OPENCODE_API_KEY", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeTestHosts();
});

const authFile = (content: unknown) => writeFileSync(join(data, "opencode", "auth.json"), JSON.stringify(content));
const database = (rows: readonly (readonly [provider: string, value: unknown, active?: number])[]) => {
  const db = new DatabaseSync(join(data, "opencode", "opencode.db"));
  db.exec("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)");
  rows.forEach(([provider, value, active = 1], at) =>
    db.prepare("INSERT INTO credential VALUES (?1, ?2, ?3, ?4)").run(provider, JSON.stringify(value), active, at),
  );
  db.close();
};
const account = (over: object = {}) => ({ type: "oauth", access: SECRET, refresh: "r", expires: Date.now() + HOUR, metadata: { server: "https://opencode.ai/console", orgID: "org_1" }, ...over });

const read = () => Effect.runPromise(goLimits(toStandIn));
const refusal = () => Effect.runPromise(Effect.flip(goLimits(toStandIn)));

describe("OpenCode Go's limits", () => {
  it("are read with OpenCode 1's key file", async () => {
    authFile({ anthropic: { type: "api", key: "other" }, "opencode-go": { type: "api", key: SECRET } });
    const [pool] = await read();
    expect(asked).toMatchObject([{ url: "/inference/go/v1/usage", headers: { authorization: `Bearer ${SECRET}` } }]);
    expect(asked[0]!.headers["x-opencode-org-id"]).toBeUndefined();
    expect(pool).toMatchObject({
      name: "OpenCode Go",
      models: "opencode-go/",
      usage: { five_hour: { utilization: Math.fround(0.3) }, seven_day: { utilization: 1 }, subscription_month: { utilization: 0.5, minutes: 31 * 24 * 60 } },
    });
    expect(pool!.usage.seven_day!.resets_at).toBeGreaterThan(Date.now() / 1000 + 39 * 3600);
  });

  it("are read with the account OpenCode 2 has in use, for its workspace, over a stale key file", async () => {
    authFile({ opencode: { type: "api", key: "stale" } });
    // The one in use is not the newest.
    database([["opencode", account(), 1], ["opencode", account({ access: "not-in-use" }), 0]]);
    await read();
    expect(asked[0]!.headers).toMatchObject({ authorization: `Bearer ${SECRET}`, "x-opencode-org-id": "org_1" });
  });

  it("take a Go key before the account, and the environment's when OpenCode keeps none", async () => {
    database([["opencode", account({ access: "account" })], ["opencode-go", { type: "key", key: SECRET }]]);
    await read();
    rmSync(join(data, "opencode", "opencode.db"));
    vi.stubEnv("OPENCODE_API_KEY", "from-env");
    await read();
    expect(asked.map((one) => one.headers.authorization)).toEqual([`Bearer ${SECRET}`, "Bearer from-env"]);
  });

  it("are none, with no request, without a sign-in opencode.ai takes", async () => {
    expect(await read()).toEqual([]);
    database([["opencode", account({ metadata: { server: "https://console.example.com" } })]]);
    expect(await read()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("are not asked for with an expired account, which is left for OpenCode to renew", async () => {
    database([["opencode", account({ expires: Date.now() - 1 })]]);
    expect((await refusal()).message).toContain("expired");
    expect(asked).toEqual([]);
  });

  it.each([401, 403])("are none when OpenCode answers %i", async (status) => {
    authFile({ "opencode-go": { type: "api", key: SECRET } });
    answer = json(status, { type: "error" });
    expect(await read()).toEqual([]);
  });

  it("fail, without the key in the words, when the answer is not usage or there is none", async () => {
    authFile({ "opencode-go": { type: "api", key: SECRET } });
    answer = json(500, { echo: SECRET });
    const failed = [await refusal()];
    answer = json(200, { echo: SECRET });
    failed.push(await refusal());
    answer = (response) => void response.destroy();
    failed.push(await refusal());
    // A key no header can carry: what fetch throws quotes it.
    authFile({ "opencode-go": { type: "api", key: `${SECRET}\nsecond` } });
    failed.push(await refusal());
    expect(failed.map((error) => error.message)).toEqual(["OpenCode answered 500", "unreadable usage answer", "could not reach OpenCode", "could not reach OpenCode"]);
    expect(inspect(failed, { depth: 10 })).not.toContain(SECRET);
  });

  it("do not follow a redirect", async () => {
    authFile({ "opencode-go": { type: "api", key: SECRET } });
    let elsewhere = 0;
    const other = await listen((_headers, _url, response) => (elsewhere++, json(200, usage())(response)));
    answer = (response) => void response.writeHead(307, { location: `${other.at}/stolen` }).end();
    expect((await refusal()).message).toBe("could not reach OpenCode");
    expect(elsewhere).toBe(0);
    other.close();
  });

  it("know a month's length from its reset, unless several buying days share it", () => {
    const days = (year: number, month: number, day: number) => {
      const minutes = monthMinutes(Date.UTC(year, month - 1, day, 12));
      return minutes === null ? null : minutes / 1440;
    };
    expect([days(2027, 1, 15), days(2027, 3, 15), days(2027, 3, 30), days(2027, 3, 31), days(2027, 5, 31)]).toEqual([31, 28, 30, 31, 31]);
    expect([days(2027, 2, 28), days(2027, 4, 30), days(2028, 2, 29)]).toEqual([null, null, null]);
  });
});

/** A host whose OpenCode reads its limits from the stand-in. */
async function host() {
  authFile({ "opencode-go": { type: "api", key: SECRET } });
  const h = await testHost({
    adapters: { opencode: { usage: { ...opencode.usage!, read: () => goLimits(toStandIn) } }, codex: { usage: null } },
    outside: { fakeAgent: false },
    extensions: {
      subagents: {
        silence: () => undefined, targets: () => ["opencode"], notifyBlocked: () => undefined, isStaleNotice: () => false,
        gatherReports: (message, queue) => ({ message, queue, taken: [] }), beginLive: () => true, notLive: () => true, readLive: () => undefined, isReport: () => false,
      },
    },
  });
  h.host.settings.edit((settings) => {
    settings.custom_subagents.opencode_catalog = ["opencode-go/kimi", "opencode/big-pickle"].map((id) => ({ efforts: null, id, name: id }));
  });
  await Effect.runPromise(h.host.harnesses.list);
  return { ...h, refresh: () => Effect.runPromise(h.usage.refresh(["opencode"])) };
}

describe("a host with OpenCode Go", () => {
  it("shows three meters, and only Go models spend from them", async () => {
    const h = await host();
    await h.refresh();
    const windows = h.usage.windows();
    expect(windows.map((row) => `${row.id} ${row.label} ${Math.round(row.usedPct!)} ${row.windowDurationMins}`)).toEqual([
      "opencode-go/five_hour OpenCode Go 5-hour 30 300",
      "opencode-go/seven_day OpenCode Go 7-day 100 10080",
      "opencode-go/subscription_month OpenCode Go Monthly 50 44640",
    ]);
    expect(h.usage.limits("opencode", "opencode-go/kimi")).toMatchObject({ five_hour: {}, seven_day: { utilization: 1 }, subscription_month: { utilization: 0.5 } });
    expect(h.usage.paceWindows("opencode", "opencode-go/kimi")).toHaveLength(3);
    for (const free of ["opencode/big-pickle", "opencode-gopher/x", null]) {
      expect(h.usage.limits("opencode", free)).toEqual({ five_hour: null, seven_day: null });
      expect(h.usage.paceWindows("opencode", free)).toEqual([]);
    }
    expect(h.advice.roomLeft("opencode", "opencode-go/kimi")).toBe(0);
    expect(h.advice.roomLeft("opencode", "opencode/big-pickle")).toBeNull();
    expect(h.usage.peers("claude", Date.now())).toMatchObject([{ harnessKey: "opencode", hasHeadroom: true, knownUsage: true }]);
    expect(h.usage.overview(Date.now())).toContain("- OpenCode (opencode): OpenCode Go 5-hour: 30% used");
    expect(inspect([h.events, windows], { depth: 10 })).not.toContain(SECRET);
  });

  it("holds up a session on a Go model until the spent window resets, and no other", async () => {
    const h = await host();
    await h.refresh();
    const paid = h.add({ harness: "opencode", model: "opencode-go/kimi", status: "limited", lastActivity: Date.now() - 1 });
    const free = h.add({ harness: "opencode", model: "opencode/big-pickle", status: "limited", lastActivity: Date.now() - 1 });
    const weekly = h.usage.windows().find((row) => row.id === "opencode-go/seven_day")!.resetsAt;
    expect(resetDeadline(h.host, paid)).toBe(weekly);
    expect(resetDeadline(h.host, free)).toBeNull();
  });

  it("drops the meters once the plan is gone, keeps them while OpenCode is out of reach", async () => {
    const h = await host();
    await h.refresh();
    answer = json(500, {});
    await h.refresh();
    expect(h.usage.windows()).toHaveLength(3);
    answer = json(403, {});
    await h.refresh();
    expect(h.usage.windows()).toEqual([]);
    expect(h.events.filter((event) => event.type === "usage")).toHaveLength(2);
    // As an agent nobody tracks, not one whose reading is missing.
    expect(h.usage.peers("claude", Date.now())).toMatchObject([{ harnessKey: "opencode", summary: "usage not tracked", hasHeadroom: true }]);
  });
});

it.each([
  "OpenCode Go 5 hour usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
  "OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
  "Internal error: OpenCode Go usage limit reached.",
  "Weekly usage limit reached. Resets in 2 days.",
  "Monthly usage limit reached. Resets in 12 days.",
])("%j is a usage limit", (words) => expect(usageLimitMessage(words)).not.toBeNull());

it("a session hears once that its monthly allowance is nearly spent", () => {
  const month = { utilization: 0.95, resets_at: Date.now() + HOUR, seen_at: 0 };
  const nudge = new RunwayTracker().observe({ five_hour: null, seven_day: null, subscription_month: month }, 0, false, Date.now());
  expect(nudge?.message).toContain("monthly usage limit (95% used");
});
