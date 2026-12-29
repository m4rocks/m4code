import { existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, vi } from "vite-plus/test";

import { tempDir } from "../git/test-repo.ts";
import {
  answerRequest,
  askHost,
  type BridgeRequest,
  CANCEL,
  DETACH_ASK,
  DETACHED_ASK,
  GATED_TOOLS,
  PATIENCE_MS,
  takeRequests,
} from "./files.ts";

const next = async (data: string): Promise<BridgeRequest> =>
  vi.waitFor(
    async () => {
      const [request] = await takeRequests(data);
      expect(request).toBeDefined();
      return request!;
    },
    { timeout: 10_000, interval: 20 },
  );

test("a request is handed out once and answered, and stale files are cleaned up", async () => {
  const data = tempDir();
  const before = Date.now();
  const asked = askHost(data, "code:c1", "list_code_sessions", { n: 1 });
  const taken = await next(data);
  expect(taken.createdAt).toBeGreaterThanOrEqual(before);
  expect(taken).toMatchObject({ from: "code:c1", tool: "list_code_sessions", args: { n: 1 } });
  expect(await takeRequests(data)).toEqual([]);
  answerRequest(data, taken.id, { ok: true, text: "two sessions" });
  expect(await asked).toEqual({ ok: true, text: "two sessions" });

  const refused = askHost(data, "code:s1", "read_code_session", {});
  answerRequest(data, (await next(data)).id, { ok: false, text: "The user declined." });
  expect(await refused).toEqual({ ok: false, text: "The user declined." });

  // An answer nobody collected is removed once it is old.
  answerRequest(data, "stale", { ok: true, text: "x" });
  answerRequest(data, "fresh", { ok: true, text: "x" });
  const old = new Date(Date.now() - 3 * PATIENCE_MS);
  utimesSync(join(data, "bridge", "res", "stale.json"), old, old);
  await takeRequests(data);
  expect(readdirSync(join(data, "bridge", "res"))).toEqual(["fresh.json"]);

  // Requests nobody waits for any more, and ones that do not read, are dropped.
  const req = join(data, "bridge", "req");
  writeFileSync(
    join(req, "old.json"),
    JSON.stringify({ id: "old", from: "code:c", tool: "list_devices", args: null, deadline: 1 }),
  );
  writeFileSync(join(req, "bad.json"), "{");
  writeFileSync(join(req, "half.json"), JSON.stringify({ id: "half", from: "code:c" }));
  writeFileSync(join(req, ".writing.tmp"), "{}");
  expect(await takeRequests(data)).toEqual([]);
  expect(readdirSync(req)).toEqual([".writing.tmp"]);
});

test("a call given up after the host took it says so, for a check and a question only", async () => {
  for (const [tool, word] of [
    ["run_check", CANCEL],
    ["ask_user", DETACH_ASK],
  ] as const) {
    const data = tempDir();
    const gaveUp = new AbortController();
    const asked = askHost(data, "code:c1", tool, {}, gaveUp.signal);
    const request = await next(data);
    gaveUp.abort();
    expect(await next(data)).toMatchObject({ tool: word, from: "code:c1", args: { id: request.id } });
    expect((await asked).ok).toBe(false);
  }
  const data = tempDir();
  const gaveUp = new AbortController();
  const asked = askHost(data, "code:c1", "list_devices", {}, gaveUp.signal);
  await next(data);
  gaveUp.abort();
  expect(await asked).toEqual({ ok: false, text: "m4code closed the session." });
  expect(await takeRequests(data)).toEqual([]);
});

test("a call given up before the host took it is taken back without a word", async () => {
  const data = tempDir();
  const gaveUp = new AbortController();
  gaveUp.abort();
  expect((await askHost(data, "code:c1", "run_check", {}, gaveUp.signal)).ok).toBe(false);
  expect(await takeRequests(data)).toEqual([]);
});

test("patience running out reads as a question left open for ask_user alone", async () => {
  const data = tempDir();
  expect(await askHost(data, "code:c1", "ask_user", {}, undefined, 1)).toEqual({ ok: false, text: DETACHED_ASK });
  expect(await askHost(data, "code:c1", "list_devices", {}, undefined, 1)).toEqual({
    ok: false,
    text: "m4code got no answer from the user in time.",
  });
  expect(existsSync(join(data, "bridge", "req"))).toBe(true);
  expect(readdirSync(join(data, "bridge", "req"))).toEqual([]);
});

test("every tool that may wait for the user's OK says when its caller gives up", async () => {
  for (const tool of GATED_TOOLS) {
    const data = tempDir();
    const gaveUp = new AbortController();
    const asked = askHost(data, "code:c1", tool, {}, gaveUp.signal);
    const request = await next(data);
    gaveUp.abort();
    expect(await next(data), tool).toMatchObject({ tool: CANCEL, args: { id: request.id } });
    await asked;
  }
  expect([...GATED_TOOLS].sort((x, y) => x.localeCompare(y))).toEqual([
    "close_session",
    "send_session_message",
    "set_model",
    "set_session_device",
    "start_code_session",
  ]);
});
