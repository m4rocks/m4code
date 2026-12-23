import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { close, init, layer, log } from "./logging.ts";

const data = mkdtempSync(join(tmpdir(), "m4code logs "));
const path = join(data, "logs", "host.ndjson");
afterAll(() => {
  close();
  rmSync(data, { recursive: true, force: true });
});

const lines = () => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { level: string; fields: object });

describe("logging", () => {
  it("writes one JSON object a line, from info up", async () => {
    init(data, "host");
    log("DEBUG", "hidden");
    log("INFO", "plain", { a: 1 });
    await Effect.runPromise(Effect.logWarning("from effect").pipe(Effect.annotateLogs("thread", "t"), Effect.provide(layer)));
    expect(lines().map((l) => [l.level, l.fields])).toEqual([
      ["INFO", { message: "plain", a: 1 }],
      ["WARN", { message: "from effect", thread: "t" }],
    ]);
  });

  it("follows M4CODE_LOG", () => {
    process.env["M4CODE_LOG"] = "other=trace,m4code=error";
    try {
      init(data, "host");
      const before = lines().length;
      log("WARN", "no");
      log("ERROR", "yes");
      expect(lines().length).toBe(before + 1);
    } finally {
      delete process.env["M4CODE_LOG"];
    }
  });

  it("keeps the previous run once the file is large", () => {
    close();
    writeFileSync(path, "x".repeat(5 * 1024 * 1024 + 1));
    init(data, "host");
    log("INFO", "new");
    expect(lines().length).toBe(1);
    expect(statSync(join(data, "logs", "host.1.ndjson")).size).toBeGreaterThan(5 * 1024 * 1024);
  });
});
