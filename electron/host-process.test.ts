import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { type Connection, HostSupervisor, type HostNotice, readHostLine, type Timings } from "./host-process.ts";

const standIn = fileURLToPath(new URL("./test/stand-in-host.mjs", import.meta.url));
const folders: string[] = [];
const supervisors: HostSupervisor[] = [];

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((supervisor) => supervisor.stop()));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function supervise(modes: string[], timings: Partial<Timings> = {}, token: () => string | null = () => "secret") {
  const folder = mkdtempSync(join(tmpdir(), "m4code-supervisor-"));
  folders.push(folder);
  const state = join(folder, "starts");
  const seen = { restarted: [] as Connection[], gaveUp: [] as string[], notices: [] as HostNotice[] };
  const supervisor = new HostSupervisor({
    command: { program: process.execPath, args: [standIn, state, ...modes], env: process.env },
    token,
    log: () => undefined,
    notify: (notice) => seen.notices.push(notice),
    restarted: (connection) => seen.restarted.push(connection),
    gaveUp: (why) => seen.gaveUp.push(why),
    timings: { firstDelayMs: 5, ...timings },
  });
  supervisors.push(supervisor);
  const starts = () => Number(readFileSync(state, "utf8").split("\n")[0]);
  return { supervisor, seen, state, starts };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("readHostLine", () => {
  it("reads only the contract's lines", () => {
    expect(readHostLine('{"m4code":"ready","url":"ws://x/ws"}')).toEqual({ type: "ready", url: "ws://x/ws" });
    expect(readHostLine('{"m4code":"update","error":null}')).toEqual({ type: "update", error: null });
    expect(readHostLine("listening")).toBeNull();
    expect(readHostLine("null")).toBeNull();
    expect(readHostLine('{"m4code":"ready"}')).toBeNull();
    expect(readHostLine('{"url":"ws://x/ws"}')).toBeNull();
    expect(readHostLine('{"m4code":"notify","title":"t"}')).toBeNull();
  });
});

describe("HostSupervisor", () => {
  it("connects with the token the host wrote, hears notices and asks about updates", async () => {
    const { supervisor, seen } = supervise(["ready"]);
    await expect(supervisor.start()).resolves.toEqual({ url: "ws://127.0.0.1:1/ws", token: "secret", attached: false });
    await expect(supervisor.prepareUpdate()).resolves.toBeNull();
    expect(seen.notices).toEqual([{ threadId: null, title: "t", body: "b", kind: "finished" }]);
  });

  it("passes on why an update cannot go ahead", async () => {
    const { supervisor } = supervise(["busy"]);
    await supervisor.start();
    await expect(supervisor.prepareUpdate()).resolves.toBe("busy");
  });

  it("ends the host by closing its stdin and leaves nothing running", async () => {
    const { supervisor } = supervise(["ready"]);
    await supervisor.start();
    const pid = supervisor.pid!;
    await supervisor.stop();
    expect(alive(pid)).toBe(false);
  });

  it("kills the host and its children when it does not end in time", async () => {
    const { supervisor, state } = supervise(["tree"], { quitMs: 100 });
    await supervisor.start();
    const pid = supervisor.pid!;
    const child = await vi.waitFor(() => Number(readFileSync(`${state}.child`, "utf8")));
    await supervisor.stop();
    expect(alive(pid)).toBe(false);
    await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 5_000 });
  });

  it("starts a crashed host again and says where it is now", async () => {
    const { supervisor, seen, starts } = supervise(["crash", "ready"]);
    await supervisor.start();
    await vi.waitFor(() => expect(seen.restarted).toHaveLength(1), { timeout: 5_000 });
    expect(seen.restarted[0]!.url).toBe("ws://127.0.0.1:2/ws");
    expect(starts()).toBe(2);
    expect(seen.gaveUp).toEqual([]);
  });

  it("gives up after five restarts in a row", async () => {
    const { supervisor, seen, starts } = supervise(["crash", "refuse"]);
    await supervisor.start();
    await vi.waitFor(() => expect(seen.gaveUp).toEqual(["no room"]), { timeout: 10_000 });
    expect(starts()).toBe(6);
  });

  it("does not start a host again that could not read its command line", async () => {
    const { supervisor, seen, starts } = supervise(["crash", "badargs"]);
    await supervisor.start();
    await vi.waitFor(() => expect(seen.gaveUp).toHaveLength(1), { timeout: 5_000 });
    expect(starts()).toBe(2);
  });

  it("fails the first start in the host's words, without trying again", async () => {
    const { supervisor, starts } = supervise(["refuse"]);
    await expect(supervisor.start()).rejects.toThrow("no room");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(starts()).toBe(1);
  });

  it("attaches to another host and does not count its exit as a crash", async () => {
    const { supervisor, seen, starts } = supervise(["attach"]);
    await expect(supervisor.start()).resolves.toMatchObject({ attached: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(starts()).toBe(1);
    expect(seen.restarted).toEqual([]);
    expect(supervisor.connection).not.toBeNull();
  });

  it("does not wait for ever for a host that says nothing", async () => {
    const { supervisor } = supervise(["silent"], { readyMs: 200 });
    await expect(supervisor.start()).rejects.toThrow("too long");
  });

  it("fails when the host left no token", async () => {
    const { supervisor } = supervise(["ready"], {}, () => null);
    await expect(supervisor.start()).rejects.toThrow("sign in");
  });
});
