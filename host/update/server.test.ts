import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";

import { failure } from "../base/errors.ts";
import type { AppFields } from "../core/updates.ts";
import type { UpdateSource } from "./download.ts";
import { serverTarget } from "./manifest.ts";
import { serverRoot, serverUpdater, type ServerUpdaterNeeds } from "./server.ts";
import { testKey, type TestKey } from "./test-sign.ts";

const key = testKey();
const target = serverTarget();
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const temp = (prefix: string): string => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
};

/** A fake package folder whose launcher answers `--version` and `--selfcheck`. */
function makePackage(dir: string, version: string, selfcheck = 0): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "out", "host.mjs"), `// fake ${version}`);
  const launcher = join(dir, "bin", "m4code-server");
  writeFileSync(launcher, `#!/bin/sh\ncase "$1" in\n  --version) echo "m4code ${version}" ;;\n  --selfcheck) exit ${selfcheck} ;;\nesac\n`);
  chmodSync(launcher, 0o755);
}

/** The release tarball of a fake package, the way packServer makes it: one top-level folder. */
function packPackage(version: string, selfcheck = 0): Buffer {
  const work = temp("m4code-pack-");
  makePackage(join(work, "m4code-server"), version, selfcheck);
  const archive = join(work, "pkg.tar.gz");
  expect(spawnSync("tar", ["-czf", archive, "-C", work, "m4code-server"]).status).toBe(0);
  return readFileSync(archive);
}

/** A loopback feed serving one signed tarball, with a count of downloads so shared checks can be proved. */
async function serveFeed(
  tarball: Buffer,
  version: string,
  signing: TestKey = key,
): Promise<{ source: () => UpdateSource; downloads: () => number; close: () => Promise<void> }> {
  let downloads = 0;
  let feedJson = "";
  const server = createServer((request, response) => {
    if (request.url === "/latest.json") response.end(feedJson);
    else if (request.url === "/pkg.tar.gz") {
      downloads++;
      response.end(tarball);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  feedJson = JSON.stringify({ version, platforms: { [target]: { url: `${base}/pkg.tar.gz`, signature: signing.sign(tarball, version) } } });
  return {
    source: () => ({
      endpoint: `${base}/latest.json`,
      publicKey: key.publicKey,
      current: "1.0.0",
      targets: [target],
      fetch,
      loopback: true,
    }),
    downloads: () => downloads,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The updater with a controller-like report that merges fields into a readable state. */
function rig(root: string, over: Partial<ServerUpdaterNeeds> = {}) {
  const reports: { fields: Partial<AppFields>; replyTo: string | null | undefined; replyError: string | null | undefined }[] = [];
  const events: string[] = [];
  let ended = 0;
  let prepareRefusal: string | null = null;
  let state: UpdateState = {
    canUpdate: true,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  };
  const needs: ServerUpdaterNeeds = {
    root,
    prepareUpdate: Effect.suspend(() => (prepareRefusal === null ? Effect.void : Effect.fail(failure(prepareRefusal)))),
    endRequested: () => {
      ended++;
      events.push("end");
    },
    report: (fields, replyTo, replyError) => {
      reports.push({ fields, replyTo, replyError });
      events.push(`report:${replyTo ?? "-"}`);
      state = { ...state, ...fields };
    },
    ...over,
  };
  return {
    updater: serverUpdater(needs),
    reports,
    events,
    ended: () => ended,
    state: () => state,
    refusePrepare: (message: string | null) => {
      prepareRefusal = message;
    },
  };
}

/** Waits until `until` holds, failing after five seconds. */
async function waitFor(until: () => boolean): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (until()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the wait timed out");
}

describe("serverRoot", () => {
  it("accepts only a packaged Linux server under systemd", () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const argv1 = join(dir, "out", "host.mjs");
    const env = { SYSTEMD_EXEC_PID: "42" };
    expect(serverRoot(argv1, env, "linux", 42)).toBe(dir);
    expect(serverRoot(argv1, env, "darwin", 42)).toBeNull();
    expect(serverRoot(argv1, { SYSTEMD_EXEC_PID: "41" }, "linux", 42)).toBeNull();
    expect(serverRoot(argv1, {}, "linux", 42)).toBeNull();
    expect(serverRoot(join(dir, "host", "main.ts"), env, "linux", 42)).toBeNull();
    expect(serverRoot(undefined, env, "linux", 42)).toBeNull();

    const bare = temp("m4code-bare-");
    mkdirSync(join(bare, "out"), { recursive: true });
    writeFileSync(join(bare, "out", "host.mjs"), "");
    expect(serverRoot(join(bare, "out", "host.mjs"), env, "linux", 42)).toBeNull();
  });
});

// The updater itself is Linux-gated (serverRoot), and these tests spawn a POSIX launcher and tar, so Windows skips them.
describe.runIf(process.platform !== "win32")("check", () => {
  it("stages a verified update beside the package and reports ready", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready" || state().status === "error");
      expect(state()).toMatchObject({ status: "ready", availableVersion: "2.0.0", error: null });
      // Staged as its own package folder; the running package is untouched.
      expect(readFileSync(join(`${dir}.next`, "out", "host.mjs"), "utf8")).toBe("// fake 2.0.0");
      expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");
      expect(reports.find((r) => r.replyTo === "req-1")?.fields).toMatchObject({ status: "ready", availableVersion: "2.0.0" });
    } finally {
      await feed.close();
      rmSync(`${dir}.next`, { recursive: true, force: true });
    }
  });

  it("reports an error and clears the staging folder on a bad signature", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0", testKey());
    try {
      const { updater, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "error");
      expect(state().error).toContain("another key");
      expect(existsSync(`${dir}.next`)).toBe(false);
    } finally {
      await feed.close();
    }
  });

  it("reports an error when the staged build fails its selfcheck", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0", 1), "2.0.0");
    try {
      const { updater, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "error");
      expect(state().error).toContain("selfcheck");
      expect(existsSync(`${dir}.next`)).toBe(false);
    } finally {
      await feed.close();
    }
  });

  it("reports idle when the feed has nothing newer", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("1.0.0"), "1.0.0");
    try {
      const { updater, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().checkedAt !== null);
      expect(state()).toMatchObject({ status: "idle", availableVersion: null });
    } finally {
      await feed.close();
    }
  });

  it("shares one download between concurrent checks and answers both", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      updater.command("check", "req-2");
      await waitFor(() => reports.filter((r) => r.replyTo !== null).length === 2);
      expect(feed.downloads()).toBe(1);
      expect(reports.find((r) => r.replyTo === "req-1")?.fields).toMatchObject({ status: "ready" });
      expect(reports.find((r) => r.replyTo === "req-2")?.fields).toMatchObject({ status: "ready" });
      expect(state().status).toBe("ready");
    } finally {
      await feed.close();
      rmSync(`${dir}.next`, { recursive: true, force: true });
    }
  });

  it("reuses the staged update on a recheck instead of downloading again", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready");
      updater.command("check", "req-2");
      await waitFor(() => reports.some((r) => r.replyTo === "req-2"));
      expect(feed.downloads()).toBe(1);
      expect(state()).toMatchObject({ status: "ready", availableVersion: "2.0.0" });
    } finally {
      await feed.close();
      rmSync(`${dir}.next`, { recursive: true, force: true });
    }
  });

  it("answers a check during an install without touching the staging folder", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, ended, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready");
      updater.command("install", "req-2");
      await waitFor(() => ended() === 1);
      const staged = readFileSync(join(`${dir}.next`, "out", "host.mjs"), "utf8");
      updater.command("check", "req-3");
      await waitFor(() => reports.some((r) => r.replyTo === "req-3"));
      // No new download, and the committed staging folder is untouched.
      expect(feed.downloads()).toBe(1);
      expect(readFileSync(join(`${dir}.next`, "out", "host.mjs"), "utf8")).toBe(staged);
      expect(reports.find((r) => r.replyTo === "req-3")?.fields).toEqual({});
      rmSync(`${dir}.next`, { recursive: true, force: true });
      rmSync(`${dir}.previous`, { recursive: true, force: true });
    } finally {
      await feed.close();
    }
  });
});

describe.runIf(process.platform !== "win32")("install and swap", () => {
  it("answers installing, ends the host, and swaps the folders on exit", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, events, ended, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready");

      updater.command("install", "req-2");
      await waitFor(() => ended() === 1);
      const reply = reports.find((r) => r.replyTo === "req-2");
      expect(reply?.fields).toMatchObject({ status: "installing" });
      expect(reply?.replyError).toBeUndefined();
      // The answer goes out before the host is asked to end.
      expect(events.indexOf("report:req-2")).toBeLessThan(events.indexOf("end"));
      // The swap has not run while the host is still up.
      expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");

      expect(updater.swapOnExit()).toBe(true);
      expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 2.0.0");
      expect(readFileSync(join(`${dir}.previous`, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");
      expect(existsSync(`${dir}.next`)).toBe(false);
      // One swap per install.
      expect(updater.swapOnExit()).toBe(false);
      rmSync(`${dir}.previous`, { recursive: true, force: true });
    } finally {
      await feed.close();
    }
  });

  it("refuses to install when nothing is ready, and when prepareUpdate refuses", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const notReady = rig(dir);
    notReady.updater.command("install", "req-1");
    await waitFor(() => notReady.reports.length === 1);
    expect(notReady.reports[0]?.replyError).toBe("No downloaded update is ready. Check for updates first.");
    expect(notReady.ended()).toBe(0);

    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const busy = rig(dir, { source: feed.source });
      busy.updater.command("check", "req-2");
      await waitFor(() => busy.state().status === "ready");
      busy.refusePrepare("a session is busy");
      busy.updater.command("install", "req-3");
      await waitFor(() => busy.reports.some((r) => r.replyTo === "req-3"));
      expect(busy.reports.find((r) => r.replyTo === "req-3")?.replyError).toBe("a session is busy");
      expect(busy.ended()).toBe(0);
      expect(busy.updater.swapOnExit()).toBe(false);
      // The staged update survives the refusal, so a later install can go ahead.
      busy.refusePrepare(null);
      busy.updater.command("install", "req-4");
      await waitFor(() => busy.ended() === 1);
      rmSync(`${dir}.next`, { recursive: true, force: true });
      rmSync(`${dir}.previous`, { recursive: true, force: true });
    } finally {
      await feed.close();
    }
  });

  it("puts the old package back when the staged folder is gone at swap time", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, ended, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready");
      updater.command("install", "req-2");
      await waitFor(() => ended() === 1);
      // The staging folder is lost before the swap: the rename fails and the old package goes back.
      rmSync(`${dir}.next`, { recursive: true, force: true });
      expect(updater.swapOnExit()).toBe(true);
      expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");
      expect(existsSync(`${dir}.previous`)).toBe(false);
    } finally {
      await feed.close();
    }
  });

  it("refuses an install while a check is still running, and allows it once the check settles", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, reports, ended, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      // The check is in flight (its first await has not settled), so the install must not race it.
      updater.command("install", "req-2");
      await waitFor(() => reports.some((r) => r.replyTo === "req-2"));
      expect(reports.find((r) => r.replyTo === "req-2")?.replyError).toBe("A check is still running. Try the install again when it finishes.");
      expect(ended()).toBe(0);
      // Once the check settles, the install goes ahead with what it staged.
      await waitFor(() => state().status === "ready");
      updater.command("install", "req-3");
      await waitFor(() => ended() === 1);
      expect(reports.find((r) => r.replyTo === "req-3")?.fields).toMatchObject({ status: "installing" });
      rmSync(`${dir}.next`, { recursive: true, force: true });
      rmSync(`${dir}.previous`, { recursive: true, force: true });
    } finally {
      await feed.close();
    }
  });

  it("leaves a foreign folder at the backup path untouched and keeps the running package", async () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const feed = await serveFeed(packPackage("2.0.0"), "2.0.0");
    try {
      const { updater, ended, state } = rig(dir, { source: feed.source });
      updater.command("check", "req-1");
      await waitFor(() => state().status === "ready");
      // A foreign folder occupies the backup path.
      mkdirSync(`${dir}.previous`, { recursive: true });
      writeFileSync(join(`${dir}.previous`, "keep-me.txt"), "mine");
      updater.command("install", "req-2");
      await waitFor(() => ended() === 1);
      expect(updater.swapOnExit()).toBe(true);
      expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");
      expect(readFileSync(join(`${dir}.previous`, "keep-me.txt"), "utf8")).toBe("mine");
      rmSync(`${dir}.next`, { recursive: true, force: true });
      rmSync(`${dir}.previous`, { recursive: true, force: true });
    } finally {
      await feed.close();
    }
  });

  it("does not swap when no install was recorded", () => {
    const dir = temp("m4code-root-");
    makePackage(dir, "1.0.0");
    const { updater } = rig(dir);
    expect(updater.swapOnExit()).toBe(false);
    expect(readFileSync(join(dir, "out", "host.mjs"), "utf8")).toBe("// fake 1.0.0");
  });
});
