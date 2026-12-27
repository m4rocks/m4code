// `--pair`: the pairing code of a host that has no window to show one.

import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vite-plus/test";

import { hostCommand, hostEnv } from "./lib/env.ts";
import { Host, tempDir } from "./lib/host.ts";

const pair = (host: Host, data: string) => {
  const [program, ...before] = hostCommand();
  return spawnSync(program, [...before, "--pair", "--data", data], { encoding: "utf8", env: hostEnv(host.folders), timeout: 30_000 });
};

describe("--pair", () => {
  test("prints a code that pairs a device", async () => {
    const host = await Host.start();
    const done = pair(host, host.data);
    expect(done.stderr).toBe("");
    expect(done.status).toBe(0);
    const code = /^Pairing code: (\d{6}) /.exec(done.stdout)?.[1];
    // A host on loopback alone says that nothing else can reach it.
    expect(done.stdout).toContain("not on your tailnet");
    const answer = await host.fetch("/pair", {
      method: "POST",
      token: null,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "laptop" }),
    });
    expect(answer.status).toBe(200);
  });

  test("says so when no host runs on the folder", async () => {
    const host = await Host.start();
    const done = pair(host, tempDir());
    expect(done.status).toBe(1);
    expect(done.stderr).toContain("no host is running");
  });
});
