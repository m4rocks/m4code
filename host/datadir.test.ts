import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { writeAdvert } from "./core/advert.ts";
import { advertisedHostRuns, DEV, defaultDataDirFor, lock, prune, safeFileStem, writeAtomic } from "./datadir.ts";

const root = mkdtempSync(join(tmpdir(), "m4code datadir "));
let next = 0;
const folder = () => mkdtempSync(join(root, `${next++}-`));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** One file for every holder: rewriting it per holder could truncate it under a holder that already started. */
const holderScript = join(root, "holder.ts");
{
  const module = JSON.stringify(new URL("./datadir.ts", import.meta.url).href);
  writeFileSync(
    holderScript,
    `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
import { lock } from ${module};
const held = await Effect.runPromise(lock(process.argv[2], 0));
console.log(held === null ? "taken" : "held");
setInterval(() => {}, 1000);`,
  );
}

const take = (dir: string, patience = 0) => Effect.runPromise(lock(dir, patience));

/** Another process that takes the folder and stays. */
function holder(dir: string) {
  const child = spawn(process.execPath, [holderScript, dir], { stdio: ["ignore", "pipe", "inherit"] });
  const said = new Promise<string>((resolve, reject) => {
    child.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString().trim()));
    // Not `exit`, which can come before the last of what it said.
    child.once("close", (code) => reject(new Error(`holder exited ${code}`)));
  });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { child, said, gone };
}

describe("replacing a file that another program is reading", () => {
  it.each([
    ["the advert", (path: string) => writeAdvert(path, { url: "ws://h/ws", http: "http://h", token: "t", pid: 1 })],
    ["any other file", (path: string) => writeAtomic(path, "{}")],
  ])("goes through for %s", async (_, write) => {
    const path = join(folder(), "host.json");
    write(path);
    // Windows refuses to rename over a file for as long as someone has it open.
    const reader = spawn(process.execPath, ["-e", `const fs = require("node:fs");
console.log("reading");
for (;;) try { fs.readFileSync(process.argv[1]); } catch {}`, path], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve) => reader.stdout.once("data", resolve));
      for (let i = 0; i < 50; i++) write(path);
    } finally {
      reader.kill("SIGKILL");
      await new Promise((resolve) => reader.once("close", resolve));
    }
  }, 60_000);
});

describe("the folder lock", () => {
  it("keeps a second host out until the first lets go", async () => {
    const dir = folder();
    const first = await take(dir);
    expect(first).not.toBeNull();
    expect(await take(dir)).toBeNull();
    const other = await take(folder());
    expect(other).not.toBeNull();
    other!.release();
    first!.release();
    first!.release();
    const again = await take(dir, 500);
    expect(again).not.toBeNull();
    again!.release();
  });

  it("waits for the one before it to let go", async () => {
    const dir = folder();
    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* lock(dir, 0);
        expect(first).not.toBeNull();
        const waiting = yield* Effect.forkChild(lock(dir, 3000));
        yield* TestClock.adjust("200 millis");
        expect(waiting.pollUnsafe()).toBeUndefined();
        first!.release();
        yield* TestClock.adjust("100 millis");
        return yield* Fiber.join(waiting);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(second).not.toBeNull();
    second!.release();
  });

  it("keeps out another process, and is free once that one is killed", async () => {
    const dir = folder();
    const other = holder(dir);
    try {
      expect(await other.said).toBe("held");
      expect(await take(dir, 300)).toBeNull();
    } finally {
      other.child.kill("SIGKILL");
      await other.gone;
    }
    const mine = await take(dir, 2000);
    expect(mine).not.toBeNull();
    mine!.release();
  }, 60_000);

  it("gives a folder to only one of several started at once", async () => {
    const dir = folder();
    const hosts = [holder(dir), holder(dir), holder(dir), holder(dir)];
    try {
      const said = await Promise.all(hosts.map((h) => h.said));
      // Never two. With no patience they may all see each other and all stand down.
      expect(said.filter((s) => s === "held").length).toBeLessThanOrEqual(1);
    } finally {
      for (const h of hosts) h.child.kill("SIGKILL");
      await Promise.all(hosts.map((h) => h.gone));
    }
  }, 90_000);

  /** Holds the folder as the Rust host did, and returns how to stop. */
  async function oldHost(dir: string): Promise<() => Promise<void>> {
    if (process.platform !== "win32") {
      // Its `flock` cannot be seen from here: what it advertises is what is looked at.
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
      writeFileSync(join(dir, "host.json"), JSON.stringify({ url, pid: process.pid }));
      return () => new Promise((resolve) => server.close(() => resolve()));
    }
    // `File::try_lock` is `LockFileEx` over the whole file, which `FileStream.Lock` also is.
    const script =
      "$f = [IO.File]::Open($env:LOCKED, 'OpenOrCreate', 'ReadWrite', 'ReadWrite'); $f.Lock(0, [long]::MaxValue); " +
      "[Console]::Out.WriteLine('held'); $null = [Console]::In.ReadToEnd()";
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, LOCKED: join(dir, "m4code.lock") },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return () => {
      child.stdin.end();
      return gone;
    };
  }

  it("refuses while an old Rust host has the folder, and takes it after", { timeout: 120_000 }, async () => {
    const dir = folder();
    const stop = await oldHost(dir);
    try {
      expect(await take(dir)).toBeNull();
    } finally {
      await stop();
    }
    const mine = await take(dir, 500);
    expect(mine).not.toBeNull();
    mine!.release();
  });

  it("fails, rather than report it taken, when the folder cannot be made", async () => {
    const file = join(folder(), "file");
    writeFileSync(file, "");
    await expect(take(join(file, "data"))).rejects.toThrow();
  });
});

describe("an advertised host", () => {
  const advert = (dir: string, port: number, pid: number) =>
    writeFileSync(join(dir, "host.json"), JSON.stringify({ url: `ws://127.0.0.1:${port}/ws`, pid }));

  it("runs only with a live process and an answering port", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const dir = folder();
    expect(await advertisedHostRuns(dir)).toBe(false);
    advert(dir, port, process.pid);
    expect(await advertisedHostRuns(dir)).toBe(true);
    advert(dir, port, 0x7ffffff0);
    expect(await advertisedHostRuns(dir)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    advert(dir, port, process.pid);
    expect(await advertisedHostRuns(dir)).toBe(false);
    writeFileSync(join(dir, "host.json"), "{");
    expect(await advertisedHostRuns(dir)).toBe(false);
  });
});

describe("files", () => {
  it("cannot be named out of their folder by an id", () => {
    expect(safeFileStem("../../evil")).toBe("______evil");
    expect(safeFileStem("6829d7a1-9e3d_47ca")).toBe("6829d7a1-9e3d_47ca");
    expect(safeFileStem("é😀")).toBe("__");
  });

  it("keep the layout existing users have", () => {
    const release = defaultDataDirFor(false);
    const dev = defaultDataDirFor(true);
    expect(DEV).toBe(true);
    if (process.platform === "win32") {
      const local = process.env["LOCALAPPDATA"]!;
      expect(release).toBe(join(local, "m4rocks", "m4code", "data", "v1"));
      expect(dev).toBe(join(local, "m4rocks", "m4code Dev", "data", "v1"));
    } else {
      const support =
        process.platform === "darwin"
          ? join(homedir(), "Library", "Application Support")
          : process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
      expect([release, dev]).toEqual([join(support, "m4code", "v1"), join(support, "m4code-Dev", "v1")]);
    }
  });

  it("are replaced whole, and old ones pruned", async () => {
    const dir = folder();
    const path = join(dir, "sub", "a.json");
    writeAtomic(path, "one");
    writeAtomic(path, "two");
    expect(readFileSync(path, "utf8")).toBe("two");
    const old = join(dir, "sub", "old");
    writeFileSync(old, "");
    const then = new Date(Date.now() - 100_000);
    utimesSync(old, then, then);
    const recent = join(dir, "sub", "recent");
    writeFileSync(recent, "");
    const lately = new Date(Date.now() - 10_000);
    utimesSync(recent, lately, lately);
    await Effect.runPromise(prune(join(dir, "sub"), 50));
    expect(existsSync(recent)).toBe(true);
    expect([existsSync(old), existsSync(path)]).toEqual([false, true]);
    await Effect.runPromise(prune(join(dir, "nowhere"), 0));
  });
});
