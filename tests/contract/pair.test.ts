// `--pair`: the pairing code of a host that has no window to show one.

import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vite-plus/test";

import { hostCommand, hostEnv } from "./lib/env.ts";
import { Host, tempDir } from "./lib/host.ts";

const pair = (host: Host, data: string, ...extra: string[]) => {
  const [program, ...before] = hostCommand();
  return spawnSync(program, [...before, "--pair", "--data", data, ...extra], { encoding: "utf8", env: hostEnv(host.folders), timeout: 90_000 });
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
    // Piped, without --qr: no QR, so the scripts reading this output see exactly the words.
    expect(done.stdout).not.toMatch(/[█▀▄]/);
    const answer = await host.fetch("/pair", {
      method: "POST",
      token: null,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "laptop" }),
    });
    expect(answer.status).toBe(200);
  });

  test("--qr prints a half-block QR above the words, even into a pipe", async () => {
    const host = await Host.start();
    const done = pair(host, host.data, "--qr");
    expect(done.stderr).toBe("");
    expect(done.status).toBe(0);
    const [qr, ...rest] = done.stdout.split("\n");
    expect(qr).toMatch(/^[█▀▄ ]+$/);
    expect(done.stdout).toMatch(/[█▀▄]/);
    expect(done.stdout).toContain("Pairing code: ");
    // The words still follow the code, and the code still pairs.
    expect(rest.join("\n")).toContain("not on your tailnet");
    const code = /Pairing code: (\d{6}) /.exec(done.stdout)?.[1];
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
