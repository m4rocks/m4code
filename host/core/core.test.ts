import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Device } from "@/protocol/Device";
import type { Event } from "@/protocol/Event";
import type { NotifyKind } from "@/protocol/NotifyKind";

import { failure, type Failure } from "../base/errors.ts";
import { AUTH_UNKNOWN } from "../harness/adapter.ts";
import { appDataDir, dataDir } from "../datadir.ts";
import { testAdapter } from "../session/bench.ts";
import { OneShot } from "../base/one-shot.ts";
import type { SessionCommand, SessionHandle } from "../session/handle.ts";
import { setQueueStopped } from "../session/queue-state.ts";
import { Db } from "../store/db.ts";
import { defaultSettings, type Settings } from "../store/settings.ts";
import { advertPath, readAdvert, writeAdvert } from "./advert.ts";
import { Attachments } from "./attachments.ts";
import { EventBus, type Published } from "./events.ts";
import { Folders } from "./folders.ts";
import { Harnesses } from "./harnesses.ts";
import { QueueHoldCounts, WatchedSends } from "./holds.ts";
import { LiveSessions } from "./live.ts";
import { Notifier } from "./notify.ts";
import { type Options, readOptions } from "./options.ts";
import { PeerBook } from "./peer-book.ts";
import { Presence } from "./presence.ts";
import { HOST_STOPPED, newThread, Sessions, UPDATE_BUSY, UPDATE_TERMINALS } from "./sessions.ts";
import { SettingsService, setPath } from "./settings.ts";
import { cleanTitle, titleExcerpt, Titles } from "./titles.ts";
import { testHost } from "../test-host.ts";
import { newMessage } from "../threads/create.ts";

let folder: string;
let db: Db;
beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-core-")));
  db = Db.open(join(folder, "state.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

/** What an Effect ends with: its value, or the error it fails with. */
const outcome = <A, E>(effect: Effect.Effect<A, E>): Promise<A | E> =>
  Effect.runPromise(Effect.match(effect, { onFailure: (error): A | E => error, onSuccess: (value): A | E => value }));

const run = (effect: Effect.Effect<unknown>) => void Effect.runFork(effect);

const row = (rest: Partial<ReturnType<typeof newThread>> = {}) => {
  const thread = { ...newThread("/repo", null, "claude", 5), ...rest };
  db.insertThread(thread);
  return thread;
};

describe("notifications", () => {
  const setup = (hasPendingReport?: (parentId: string) => boolean) => {
    const events = new EventBus();
    const presence = new Presence(() => undefined);
    const heard: Published[] = [];
    const pushed: NotifyKind[] = [];
    const settings = defaultSettings();
    const phones = { subscribed: true };
    events.subscribe((published) => void heard.push(published));
    const notifier = new Notifier({
      db,
      events,
      presence,
      settings: () => settings,
      push: ({ kind }) => {
        if (phones.subscribed) pushed.push(kind);
        return phones.subscribed;
      },
      fork: run,
      ...(hasPendingReport === undefined ? {} : { hasPendingReport }),
    });
    const notify = (threadId: string | null, kind: NotifyKind) => notifier.notify({ threadId, title: "Session", body: "Notice", kind });
    return { notify, notifier, presence, heard, pushed, settings, phones };
  };

  it("say nothing of a child session, not even to the desktop", () => {
    const { notify, heard, pushed } = setup();
    for (const child of [row({ parentId: "parent" }), row({ parentId: "parent", side: true })]) {
      for (const kind of ["finished", "needsYou", "failed", "limited", "info"] as const) notify(child.id, kind);
    }
    expect([heard, pushed]).toEqual([[], []]);
  });

  it("go to phones only while no window is in front", () => {
    const { notify, presence, heard, pushed } = setup();
    const nativeOnly = (kind: NotifyKind) => {
      notify(null, kind);
      return heard.at(-1)?.nativeOnly;
    };
    presence.connect("peer", "mesh");
    expect(nativeOnly("finished")).toBe(false);
    presence.setVisible("local", true);
    presence.setVisible("phone", true);
    presence.setVisible("phone", false);
    expect(nativeOnly("needsYou")).toBe(true);
    expect(nativeOnly("info")).toBe(false);
    presence.disconnect("local");
    expect(nativeOnly("needsYou")).toBe(false);
    expect(pushed).toEqual(["finished", "needsYou"]);
  });

  it("respect the switch of their kind", () => {
    const { notify, heard, settings } = setup();
    settings.notify_failed = false;
    notify(null, "failed");
    expect(heard).toEqual([]);
    notify(null, "finished");
    expect(heard).toHaveLength(1);
  });

  it("hold a parent's finished while its subagents still work", () => {
    const { notify, heard, pushed } = setup();
    const parent = row({ status: "idle" });
    const child = row({ parentId: parent.id, status: "working" });
    notify(parent.id, "finished");
    expect([heard, pushed]).toEqual([[], []]);
    // The other kinds are the parent's own news and fire all the same.
    notify(parent.id, "needsYou");
    expect(heard).toHaveLength(1);
    // A starting or waiting child holds it too, and a stopped one does not.
    db.setStatus(child.id, "needsYou", null, false);
    notify(parent.id, "finished");
    expect(heard).toHaveLength(1);
    db.setStatus(child.id, "stopped", null, false);
    notify(parent.id, "finished");
    expect(heard).toHaveLength(2);
    expect(heard.at(-1)?.event).toMatchObject({ type: "notify", kind: "finished", threadId: parent.id });
  });

  it("not hold finished for a side chat or a closed child", () => {
    const { notify, heard } = setup();
    const parent = row({ status: "idle" });
    row({ parentId: parent.id, side: true, status: "working" });
    const closed = row({ parentId: parent.id, status: "working" });
    db.setStamp(closed.id, "closed", 6);
    notify(parent.id, "finished");
    expect(heard).toHaveLength(1);
  });

  it("release a held finish once its last subagent ends without a new turn", () => {
    const { notify, notifier, heard, pushed } = setup();
    const parent = row({ status: "idle" });
    const child = row({ parentId: parent.id, status: "working" });
    notify(parent.id, "finished");
    expect([heard, pushed]).toEqual([[], []]);
    db.setStatus(child.id, "idle", null, false);
    notifier.releaseHeld(parent.id);
    expect(heard).toHaveLength(1);
    expect(heard[0]?.event).toMatchObject({ type: "notify", kind: "finished", threadId: parent.id });
    expect(pushed).toEqual(["finished"]);
    // Delivered once, never again.
    notifier.releaseHeld(parent.id);
    expect([heard.length, pushed]).toEqual([1, ["finished"]]);
  });

  it("keep a held finish while another subagent still works, and fire once the last ends", () => {
    const { notify, notifier, heard, pushed } = setup();
    const parent = row({ status: "idle" });
    const first = row({ parentId: parent.id, status: "working" });
    const second = row({ parentId: parent.id, status: "starting" });
    notify(parent.id, "finished");
    db.setStatus(first.id, "idle", null, false);
    notifier.releaseHeld(parent.id);
    expect([heard, pushed]).toEqual([[], []]);
    db.setStatus(second.id, "stopped", null, false);
    notifier.releaseHeld(parent.id);
    expect(heard).toHaveLength(1);
    expect(pushed).toEqual(["finished"]);
  });

  it("clear a held finish when the parent starts a new turn, closes or is deleted", () => {
    const { notify, notifier, heard, pushed } = setup();
    const parent = row({ status: "idle" });
    const child = row({ parentId: parent.id, status: "working" });
    notify(parent.id, "finished");
    db.setStatus(parent.id, "working", null, false);
    notifier.clearHeld(parent.id);
    db.setStatus(child.id, "stopped", null, false);
    notifier.releaseHeld(parent.id);
    expect([heard, pushed]).toEqual([[], []]);
    // A parent already in a turn waits instead of releasing while it works.
    const starting = row({ status: "idle" });
    const late = row({ parentId: starting.id, status: "working" });
    notify(starting.id, "finished");
    db.setStatus(starting.id, "starting", null, false);
    db.setStatus(late.id, "stopped", null, false);
    notifier.releaseHeld(starting.id);
    expect([heard, pushed]).toEqual([[], []]);
    // A closed or deleted parent forgets what it held.
    for (const forget of [
      (id: string) => {
        db.setStamp(id, "closed", 1);
        notifier.clearHeld(id);
      },
      (id: string) => {
        db.deleteThread(id);
        notifier.clearHeld(id);
      },
    ]) {
      const other = row({ status: "idle" });
      row({ parentId: other.id, status: "working" });
      notify(other.id, "finished");
      forget(other.id);
      notifier.releaseHeld(other.id);
    }
    expect([heard, pushed]).toEqual([[], []]);
  });

  it("refuse to release for a stopped, failed or limited parent", () => {
    const { notify, notifier, heard, pushed } = setup();
    for (const status of ["stopped", "failed", "limited"] as const) {
      const parent = row({ status });
      const child = row({ parentId: parent.id, status: "working" });
      notify(parent.id, "finished");
      db.setStatus(child.id, "idle", null, false);
      notifier.releaseHeld(parent.id);
      // A later idle turn does not resurrect what the terminal parent dropped.
      db.setStatus(parent.id, "idle", null, false);
      notifier.releaseHeld(parent.id);
    }
    expect([heard, pushed]).toEqual([[], []]);
  });

  it("hold a finish while another child still owes a report", () => {
    const pending = new Set<string>();
    const { notify, notifier, heard, pushed } = setup((parentId) => pending.has(parentId));
    const parent = row({ status: "idle" });
    const reported = row({ parentId: parent.id, status: "idle" });
    const other = row({ parentId: parent.id, status: "working" });
    pending.add(parent.id);
    // Even with no child at work, a report on its way holds the finish.
    db.setStatus(other.id, "stopped", null, false);
    notify(parent.id, "finished");
    expect([heard, pushed]).toEqual([[], []]);
    notifier.releaseHeld(parent.id);
    expect([heard, pushed]).toEqual([[], []]);
    pending.delete(parent.id);
    expect(reported.status).toBe("idle");
    notifier.releaseHeld(parent.id);
    expect(heard).toHaveLength(1);
    expect(pushed).toEqual(["finished"]);
  });

  it("re-check the switch and presence when a held finish finally fires", () => {
    const { notify, notifier, presence, heard, pushed, settings } = setup();
    const parent = row({ status: "idle" });
    const child = row({ parentId: parent.id, status: "working" });
    notify(parent.id, "finished");
    settings.notify_finished = false;
    db.setStatus(child.id, "idle", null, false);
    notifier.releaseHeld(parent.id);
    expect([heard, pushed]).toEqual([[], []]);
    // Turning it back on does not bring back a finish that was dropped.
    settings.notify_finished = true;
    notifier.releaseHeld(parent.id);
    expect([heard, pushed]).toEqual([[], []]);
    // Routing is chosen when it fires: at the computer it stays native; walking away sends it to the phone.
    presence.setActive("shell", true);
    db.setStatus(child.id, "working", null, false);
    notify(parent.id, "finished");
    db.setStatus(child.id, "idle", null, false);
    notifier.releaseHeld(parent.id);
    expect(heard).toHaveLength(1);
    expect(heard[0]?.nativeOnly).toBe(true);
    expect(pushed).toEqual([]);
    presence.setActive("shell", false);
    db.setStatus(child.id, "working", null, false);
    notify(parent.id, "finished");
    db.setStatus(child.id, "idle", null, false);
    notifier.releaseHeld(parent.id);
    expect(heard).toHaveLength(2);
    expect(heard[1]?.nativeOnly).toBe(false);
    expect(pushed).toEqual(["finished"]);
  });

  it("keep an unattended desktop quiet only when a push takes the notice", () => {
    const { notify, presence, heard, phones } = setup();
    const quiet = (kind: NotifyKind) => {
      notify(null, kind);
      return heard.at(-1)?.pushed;
    };
    expect(quiet("finished")).toBe(true);
    // Info is never pushed, so the desktop is the only one to show it.
    expect(quiet("info")).toBe(false);
    presence.setActive("shell", true);
    expect(quiet("finished")).toBe(false);
    presence.setActive("shell", false);
    phones.subscribed = false;
    expect(quiet("needsYou")).toBe(false);
  });

  it("route to the desktop alone while its user is at the computer", () => {
    const { notify, presence, heard, pushed } = setup();
    const nativeOnly = (kind: NotifyKind) => {
      notify(null, kind);
      return heard.at(-1)?.nativeOnly;
    };
    // Out of focus but attended (idle under five minutes, screen unlocked): the desktop shows it, the phone stays quiet.
    presence.setActive("shell", true);
    expect(nativeOnly("finished")).toBe(true);
    expect(pushed).toEqual([]);
    // In focus as well: still nothing leaves for the phone; the shell itself stays silent while focused.
    presence.setVisible("shell", true);
    expect(nativeOnly("needsYou")).toBe(true);
    expect(pushed).toEqual([]);
    // Stepped away (idle five minutes or locked): the phone hears it.
    presence.setVisible("shell", false);
    presence.setActive("shell", false);
    expect(nativeOnly("finished")).toBe(false);
    expect(pushed).toEqual(["finished"]);
    // No desktop connected at all: nothing is attended, so the phone hears it too.
    presence.setActive("shell", true);
    presence.disconnect("shell");
    expect(presence.anyActive).toBe(false);
    expect(nativeOnly("failed")).toBe(false);
    expect(pushed).toEqual(["finished", "failed"]);
    // Info goes to the desktop either way and never to the phone.
    presence.setActive("shell", true);
    expect(nativeOnly("info")).toBe(false);
    expect(pushed).toEqual(["finished", "failed"]);
  });

  it("reach the phone when the user walks away from a window in front", () => {
    const { notify, presence, heard, pushed } = setup();
    // In front and active: the desktop shows it, the phone stays quiet.
    presence.setVisible("shell", true);
    presence.setActive("shell", true);
    notify(null, "finished");
    expect(heard.at(-1)?.nativeOnly).toBe(true);
    expect(pushed).toEqual([]);
    // Walked away (idle five minutes or locked): the shell reports visible false, active false, so the push fires.
    presence.setVisible("shell", false);
    presence.setActive("shell", false);
    notify(null, "finished");
    expect(heard.at(-1)?.nativeOnly).toBe(false);
    expect(pushed).toEqual(["finished"]);
  });
});

describe("settings", () => {
  const setup = () => {
    const events: Event[] = [];
    const recorded: string[] = [];
    const wake: boolean[] = [];
    let harnesses = 0;
    const service = new SettingsService(db, {
      publish: (event) => void events.push(event),
      wakeLock: () => void wake.push(service.current.wake_lock),
      recordChange: (path) => void recorded.push(path),
      harnessesChanged: () => {
        harnesses++;
      },
      mcpConfigChanged: () => undefined,
    });
    return { service, events, recorded, wake, harnesses: () => harnesses };
  };
  const stored = () => db.setting("environment", "settings") as Record<string, unknown>;

  it("saving one never resets the others when one is unreadable", () => {
    const { service } = setup();
    db.setSetting("environment", "settings", { follow_up: "steer", auto_compact_k: 50, limit_policy: { kind: "from-another-version" } });
    expect(service.current.follow_up).toBe("steer");
    expect(service.set([["remove_merged_worktrees", true]], true)).toBeNull();
    expect(stored()).toMatchObject({ follow_up: "steer", auto_compact_k: 50, remove_merged_worktrees: true, limit_policy: { kind: "from-another-version" } });
    expect(service.set([["limit_policy.kind", "nonsense"]], true)?.message).toMatch(/^That setting is not valid: /);
  });

  it("several at once are one write and one event, and one bad value writes nothing", () => {
    const { service, events, recorded, wake } = setup();
    expect(service.set([["scale", 150], ["client.theme.mode", "dark"], ["wake_lock", true]], true)).toBeNull();
    expect(events).toMatchObject([{ type: "settings", settings: { scale: 150, client: { theme: { mode: "dark" } } } }]);
    expect(recorded).toEqual(["scale", "client.theme.mode", "wake_lock"]);
    expect(wake).toEqual([true]);
    expect(service.set([["client.theme.mode", "light"], ["scale", "big"]], true)).not.toBeNull();
    expect(service.value).toMatchObject({ scale: 150, client: { theme: { mode: "dark" } } });
    expect(events).toHaveLength(1);
  });

  it("one that came from a linked desktop is not recorded as changed here", () => {
    const { service, recorded } = setup();
    service.set([["scale", 2]], false);
    expect(recorded).toEqual([]);
    expect(service.current.scale).toBe(2);
  });

  it("an edit writes only what changed, and tells when the agents' list does", () => {
    const { service, events, harnesses } = setup();
    service.edit(() => undefined);
    expect(events).toHaveLength(0);
    service.edit((settings: Settings) => void (settings.scale = 3));
    expect([events.length, harnesses()]).toEqual([1, 0]);
    service.edit((settings) => void settings.claude_picked.push("opus"));
    expect([events.length, harnesses()]).toEqual([2, 1]);
  });

  it("reports a failed settings write and keeps the cached value", () => {
    const { service, events, wake } = setup();
    expect(service.set([["scale", 2]], true)).toBeNull();
    const wakes = wake.length;
    const published = events.length;
    db.connection.exec("DROP TABLE settings_kv");
    expect(service.set([["scale", 3]], true)).not.toBeNull();
    expect(service.current.scale).toBe(2);
    expect([wake.length, events.length]).toEqual([wakes, published]);
  });

  it("writes settings and client together, rolling back the first if the second fails", () => {
    const { service, events, wake } = setup();
    db.connection.exec(
      "CREATE TRIGGER refuse_client BEFORE INSERT ON settings_kv WHEN NEW.path = 'client' BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    expect(service.set([["scale", 150], ["client.theme.mode", "dark"]], true)).not.toBeNull();
    expect([stored(), db.setting("environment", "client"), service.current.scale, events.length, wake.length]).toEqual([
      null,
      null,
      null,
      0,
      0,
    ]);
    db.connection.exec("DROP TRIGGER refuse_client");
    expect(service.set([["scale", 150], ["client.theme.mode", "dark"]], true)).toBeNull();
    expect(stored()).toMatchObject({ scale: 150 });
    expect(db.setting("environment", "client")).toEqual({ theme: { mode: "dark" } });
  });

  it("does not cache defaults when reading the settings table fails", () => {
    const { service } = setup();
    db.connection.exec("ALTER TABLE settings_kv RENAME TO settings_kv_hidden");
    expect(service.current.scale).toBeNull();
    db.connection.exec("ALTER TABLE settings_kv_hidden RENAME TO settings_kv");
    db.setSetting("environment", "settings", { scale: 3 });
    expect(service.current.scale).toBe(3);
  });

  it("a path cannot reach an object's prototype", () => {
    const target: Record<string, unknown> = {};
    setPath(target, "__proto__.polluted", true);
    setPath(target, "constructor.prototype.polluted", true);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    setPath(target, "a.b", 1);
    setPath(target, "a.b.c", 2);
    expect(target["a"]).toEqual({ b: { c: 2 } });
  });
});

describe("folders", () => {
  it("the guard resolves a path before it compares", () => {
    const data = join(folder, "data");
    const outside = join(folder, "outside");
    mkdirSync(data);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "x");
    const folders = new Folders(db, data, join(folder, "home"));
    expect(folders.allows(join(data, "new.sqlite"))).toBe(true);
    const escape = `${data}/../${basename(outside)}/secret.txt`;
    expect(folders.resolve(escape)).toBe(join(outside, "secret.txt"));
    expect(folders.allows(escape)).toBe(false);
  });

  it("a link cannot smuggle a path out of the folders the host may use", () => {
    const [data, outside] = [join(folder, "data"), join(folder, "outside")];
    mkdirSync(data);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(outside, join(data, "shortcut"), "junction");
    const folders = new Folders(db, data, join(folder, "home"));
    expect(folders.resolve(join(data, "shortcut", "secret.txt"))).toBe(join(outside, "secret.txt"));
    expect(folders.allows(join(data, "shortcut", "secret.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("a project link retargeted to another folder allows only its new target", () => {
    const data = join(folder, "data");
    const home = join(folder, "home");
    const first = join(folder, "first");
    const second = join(folder, "second");
    for (const dir of [data, home, first, second]) mkdirSync(dir);
    writeFileSync(join(first, "a.txt"), "a");
    writeFileSync(join(second, "b.txt"), "b");
    const link = join(folder, "project");
    symlinkSync(first, link);
    db.addProject(link, "project", true);
    const folders = new Folders(db, data, home);
    expect([folders.allows(join(first, "a.txt")), folders.allows(join(second, "b.txt"))]).toEqual([true, false]);
    rmSync(link);
    symlinkSync(second, link);
    expect([folders.allows(join(first, "a.txt")), folders.allows(join(second, "b.txt"))]).toEqual([false, true]);
  });

  it("a system folder, or home itself, is never a workspace", async () => {
    const folders = new Folders(db, folder);
    const code = async (path: string) => ((await outcome(folders.workspace(path, true))) as { code?: string }).code;
    for (const path of ["/", homedir(), ...(process.platform === "win32" ? ["C:\\Windows\\System32"] : ["/etc"])]) {
      expect([path, await code(path)]).toEqual([path, "bad_request"]);
    }
    expect(await code("/nowhere/at/all")).toBe("not_found");
    writeFileSync(join(folder, "file"), "x");
    expect(await code(join(folder, "file"))).toBe("not_found");
    expect(await outcome(folders.workspace(folder, false))).toBe(folder);
  });

  it("a folder outside home needs the orchestrate scope", async () => {
    const [data, outside] = [join(folder, "data"), join(folder, "outside")];
    mkdirSync(data);
    mkdirSync(outside);
    const folders = new Folders(db, data, join(folder, "home"));
    expect(await outcome(folders.workspace(outside, true))).toBe(outside);
    expect(await outcome(folders.workspace(outside, false))).toMatchObject({ code: "forbidden" });
    db.addProject(outside, "outside", true);
    expect(await outcome(folders.workspace(outside, false))).toBe(outside);
  });
});

describe("starting", () => {
  it("a new app does not attach to its parent agent's host", () => {
    const before = process.env["M4CODE_DATA_DIR"];
    process.env["M4CODE_DATA_DIR"] = folder;
    try {
      expect((readOptions(["m4code"], {}) as Options).data).toBe(appDataDir());
      expect(dataDir()).toBe(folder);
      expect((readOptions(["m4code", "--data", folder], {}) as Options).data).toBe(folder);
    } finally {
      if (before === undefined) delete process.env["M4CODE_DATA_DIR"];
      else process.env["M4CODE_DATA_DIR"] = before;
    }
  });

  it.each([
    [[], {}, { ip: "127.0.0.1", port: 0 }],
    [[], { M4CODE_HOST_PORT: "9000" }, { ip: "127.0.0.1", port: 9000 }],
    [[], { M4CODE_HOST_PORT: "nope" }, { ip: "127.0.0.1", port: 0 }],
    [["--port", "8734"], { M4CODE_HOST_PORT: "9000" }, { ip: "127.0.0.1", port: 8734 }],
    [["--bind", "0.0.0.0:80", "--port", "1"], {}, { ip: "0.0.0.0", port: 80 }],
    [["--bind", "[::1]:80"], {}, { ip: "::1", port: 80 }],
  ])("%j with %j binds %j", (args, env, bind) => {
    expect(readOptions(args, env)).toMatchObject({ bind, allowAnyBind: false });
  });

  it.each([
    [["--port", "99999"], "--port 99999 is not a port number"],
    [["--port", "x"], "--port x is not a port number"],
    [["--bind", "localhost:1"], "--bind localhost:1 is not an address like 127.0.0.1:8734"],
    [["--bind", "::1:80"], "--bind ::1:80 is not an address like 127.0.0.1:8734"],
  ])("%j is refused", (args, message) => {
    expect(readOptions(args, {})).toMatchObject({ message });
  });

  it("the advert is private, whole and leaves nothing beside it", () => {
    const [data, advert] = [join(folder, "advert"), { url: "ws://127.0.0.1:1/ws", http: "http://127.0.0.1:1", token: "t", pid: 1 }];
    mkdirSync(data);
    writeAdvert(advertPath(data), advert);
    expect(JSON.parse(readFileSync(advertPath(data), "utf8"))).toEqual(advert);
    expect(readdirSync(data)).toEqual(["host.json"]);
    if (process.platform !== "win32") expect(statSync(advertPath(data)).mode & 0o777).toBe(0o600);
    expect(readAdvert(data)).toEqual({ url: advert.url, token: "t" });
    writeFileSync(advertPath(data), "{");
    expect(readAdvert(data)).toBeNull();
  });
});

describe("titles", () => {
  it("drops quotes and the period, and is at most 120 characters", () => {
    expect(cleanTitle('  "Fix mobile footer." \n')).toBe("Fix mobile footer");
    expect(cleanTitle('\n   "" ')).toBeNull();
    expect(cleanTitle("a".repeat(150))).toHaveLength(120);
  });

  it("excerpts both sides of the talk, and no more than 2000 characters", () => {
    expect(titleExcerpt([{ User: " hi " }, { Thought: "hm" }, { Agent: "hello" }])).toBe("User: hi\n\nAssistant: hello");
    expect(titleExcerpt([{ User: "x".repeat(3000) }, { Agent: "y" }])).toHaveLength(2000);
  });

  const setup = (complete: (prompt: string) => Effect.Effect<string, Failure>) => {
    const settings = { ...defaultSettings(), text_generation_model: { harness: "claude" as const, id: "small" } };
    const renamed: string[] = [];
    const early: string[] = [];
    const pending: boolean[] = [];
    const titles = new Titles({
      db,
      settings: () => settings,
      fork: run,
      publishRow: () => undefined,
      titlePending: (_id, on) => void pending.push(on),
      rename: (_id, title, fromPrompt) => {
        if (fromPrompt) early.push(title);
        else renamed.push(title);
      },
      complete: (_model, _system, prompt) => complete(prompt),
    });
    return { titles, settings, renamed, early, pending };
  };

  it("cuts the first line short at once, and a rename made meanwhile wins over the model's", () => {
    const reply = new OneShot<string>();
    const { titles } = setup(() => Effect.map(reply.wait, (title) => title ?? ""));
    const thread = row();
    titles.fromPrompt(thread.id, `\n${"word ".repeat(20)}\nmore`);
    expect(db.thread(thread.id)?.title).toBe(`${"word ".repeat(12)}…`);
    db.setTitle(thread.id, "Mine");
    reply.send("The model's");
    expect(db.thread(thread.id)?.title).toBe("Mine");
  });

  it("takes the model's title otherwise", async () => {
    const { titles } = setup(() => Effect.succeed('"Fix it."'));
    const thread = row();
    titles.fromPrompt(thread.id, "please fix it");
    await expect.poll(() => db.thread(thread.id)?.title).toBe("Fix it");
  });

  it("tells the agent the first-prompt title at once, and the model's when it replaces it", async () => {
    const reply = new OneShot<string>();
    const { titles, early } = setup(() => Effect.map(reply.wait, (title) => title ?? ""));
    const thread = row();
    titles.fromPrompt(thread.id, "please fix it");
    expect(early).toEqual(["please fix it"]);
    reply.send("Better name");
    await expect.poll(() => db.thread(thread.id)?.title).toBe("Better name");
    expect(early).toEqual(["please fix it", "Better name"]);
  });

  it("marks the title pending while the model writes it, and clears the mark when it answers", async () => {
    const reply = new OneShot<string>();
    const { titles, pending } = setup(() => Effect.map(reply.wait, (title) => title ?? ""));
    const thread = row();
    titles.fromPrompt(thread.id, "please fix it");
    expect(pending).toEqual([true]);
    reply.send("Better name");
    await expect.poll(() => pending).toEqual([true, false]);
    expect(db.thread(thread.id)?.title).toBe("Better name");
  });

  it("clears the pending mark when the model fails, leaving the provisional title", async () => {
    const { titles, pending } = setup(() => Effect.fail(failure("no model today")));
    const thread = row();
    titles.fromPrompt(thread.id, "please fix it");
    await expect.poll(() => pending).toEqual([true, false]);
    expect(db.thread(thread.id)?.title).toBe("please fix it");
  });

  it("writing a new one is refused for a missing or empty session, or with no model", async () => {
    const { titles, settings, renamed } = setup(() => Effect.succeed("New name"));
    expect(await outcome(titles.regenerate("missing"))).toMatchObject({ code: "not_found" });
    const thread = row();
    expect(await outcome(titles.regenerate(thread.id))).toMatchObject({ code: "bad_request" });
    db.saveEntries(thread.id, [[0, { User: "hi" }]], 1);
    expect(await outcome(titles.regenerate(thread.id))).toBe("New name");
    expect(renamed).toEqual(["New name"]);
    settings.text_generation_model = null as never;
    expect(await outcome(titles.regenerate(thread.id))).toMatchObject({ message: "No model is available to generate a title." });
  });
});

describe("presence", () => {
  it("lets go of a session once its last viewer leaves, and then looks at GitHub again", () => {
    let woken = 0;
    const presence = new Presence(() => {
      woken++;
    });
    presence.setViewing("a", "t", true);
    presence.setViewing("b", "t", true);
    presence.deferGithub("t");
    presence.setViewing("a", "t", false);
    expect([presence.isViewed("t"), woken]).toEqual([true, 0]);
    presence.clearViewing("b");
    expect([presence.isViewed("t"), woken]).toEqual([false, 1]);
    expect([...presence.takeGithubRecheck()]).toEqual(["t"]);
    expect([...presence.takeGithubRecheck()]).toEqual([]);
    presence.deferGithub("nobody-looks");
    expect(woken).toBe(2);
  });
});

describe("live state", () => {
  const setup = () => {
    const events = new EventBus();
    const heard: Event[] = [];
    events.subscribe(({ event }) => void heard.push(event));
    return { live: new LiveSessions(db, events, () => true), heard };
  };

  it("sends a row when its step changes, and only then", () => {
    const { live, heard } = setup();
    const { id } = row();
    live.setStep(id, "Thinking…");
    live.setStep(id, "Thinking…");
    live.setStep(id, null);
    live.setStep(id, null);
    expect(heard.map((event) => (event.type === "thread" ? [event.seq, event.thread.currentStep] : null))).toEqual([[1, "Thinking…"], [2, undefined]]);
  });

  it("sends a row when a title starts or stops pending, and only then", () => {
    const { live, heard } = setup();
    const { id } = row();
    live.setTitlePending(id, true);
    live.setTitlePending(id, true);
    live.setTitlePending(id, false);
    live.setTitlePending(id, false);
    expect(heard.map((event) => (event.type === "thread" ? [event.seq, event.thread.titlePending] : null))).toEqual([[1, true], [2, undefined]]);
  });

  it("says when a limited session carries on, and nothing of it for others", () => {
    const { live } = setup();
    const limited = row({ status: "limited" });
    db.rememberLimitReset(limited.id, 99);
    expect(live.decorate(limited)).toMatchObject({ limitResetsAt: 99, resumes: true });
    expect(live.decorate(row())).not.toHaveProperty("resumes");
  });

  it("links two different sessions that exist, and tells both", () => {
    const { live, heard } = setup();
    const [a, b] = [row(), row()];
    expect([live.link(a.id, a.id), live.link(a.id, "gone"), live.link(a.id, b.id), live.link(a.id, b.id)]).toEqual([false, false, true, false]);
    expect(heard).toMatchObject([{ threadId: a.id, state: { linkedSessions: [b.id] } }, { threadId: b.id, state: { linkedSessions: [a.id] } }]);
  });

  it("adds entries behind the ones stored", () => {
    const { live, heard } = setup();
    const { id } = row();
    live.appendEntries(id, [{ User: "a" }]);
    live.appendEntries(id, [{ Agent: "b" }]);
    expect(db.entries(id)).toEqual([{ User: "a" }, { Agent: "b" }]);
    expect(heard).toMatchObject([{ index: 0 }, { index: 1 }]);
  });
});

/** A session that writes down what it is told. */
class FakeSession {
  readonly told: SessionCommand[] = [];
  open = true;
  idle = true;
  readonly ended = new OneShot<true>();
  send(command: SessionCommand): boolean {
    if (this.open) this.told.push(command);
    return this.open;
  }
  readonly stopIfIdle = Effect.suspend(() => {
    if (this.idle) this.onEnd();
    return Effect.succeed(this.idle);
  });
  stop(): Effect.Effect<void> {
    return Effect.andThen(this.ended.wait, Effect.sync(() => this.onEnd()));
  }
  onEnd = () => undefined as void;
}

describe("sessions", () => {
  const setup = (terminals = false, autoResume = false, unresumable = false) => {
    const live = new LiveSessions(db, new EventBus(), () => false);
    const made: FakeSession[] = [];
    const sessions = new Sessions({
      db,
      live,
      fork: run,
      terminalsOpen: () => terminals,
      unresumableTerminalsOpen: () => unresumable,
      autoResumeOnStartup: () => autoResume,
      spawn: (threadId) => {
        const session = new FakeSession();
        session.onEnd = () => sessions.retire(threadId, () => undefined);
        made.push(session);
        return session as unknown as SessionHandle;
      },
    });
    return { sessions, made };
  };

  it("a command one session refuses goes to the next", () => {
    const { sessions, made } = setup();
    const { id } = row();
    sessions.start(id);
    made[0]!.open = false;
    sessions.tell(id, { type: "compact" });
    expect(made.map((session) => session.told)).toEqual([[], [{ type: "compact" }]]);
  });

  it("only a session that is stopped, open and not quiet is warmed", () => {
    const { sessions, made } = setup();
    const quiet = row();
    setQueueStopped(db, quiet.id, true);
    for (const thread of [row({ status: "failed" }), row({ closedAt: 1 }), row({ native: true }), quiet]) sessions.warm(thread);
    expect(made).toHaveLength(0);
    const thread = row();
    sessions.warm(thread);
    sessions.warm(thread);
    expect(made).toHaveLength(1);
  });

  it("an update waits for sessions at work, open terminals and one that turns out busy", async () => {
    expect(await outcome(setup(true).sessions.prepareUpdate)).toMatchObject({ message: UPDATE_BUSY });
    const { sessions, made } = setup();
    const thread = row();
    sessions.start(thread.id);
    made[0]!.idle = false;
    expect(await outcome(sessions.prepareUpdate)).toMatchObject({ message: UPDATE_BUSY });
    made[0]!.idle = true;
    expect(await outcome(sessions.prepareUpdate)).toBeUndefined();
    expect(sessions.ids).toEqual([]);
    db.setStatus(thread.id, "needsYou", null, false);
    expect(await outcome(sessions.prepareUpdate)).toMatchObject({ message: UPDATE_BUSY });
  });

  it("does not count a closed session as busy when updating", async () => {
    const { sessions } = setup();
    for (const thread of [row({ status: "working" }), row({ status: "needsYou" })]) db.setStamp(thread.id, "closed", 10);
    expect(await outcome(sessions.prepareUpdate)).toBeUndefined();
  });

  it("with auto-resume on, stops active sessions where they stand instead of blocking the update", async () => {
    const { sessions, made } = setup(false, true);
    const thread = row({ status: "working" });
    sessions.start(thread.id);
    made[0]!.idle = false;
    made[0]!.ended.send(true);
    expect(await outcome(sessions.prepareUpdate)).toBeUndefined();
    expect(sessions.closing).toBe(true);
    expect(sessions.ids).toEqual([]);
  });

  it("with auto-resume on, open terminals are left for the next start instead of blocking the update", async () => {
    const { sessions, made } = setup(true, true);
    const thread = row({ status: "working" });
    sessions.start(thread.id);
    made[0]!.idle = false;
    made[0]!.ended.send(true);
    expect(await outcome(sessions.prepareUpdate)).toBeUndefined();
    expect(sessions.closing).toBe(true);
    expect(sessions.ids).toEqual([]);
  });

  it("with auto-resume on, a terminal that cannot be respawned still blocks the update", async () => {
    const { sessions, made } = setup(true, true, true);
    const thread = row({ status: "working" });
    sessions.start(thread.id);
    made[0]!.idle = false;
    expect(await outcome(sessions.prepareUpdate)).toMatchObject({ message: UPDATE_TERMINALS });
    expect(sessions.ids).toEqual([thread.id]);
  });

  it("with auto-resume on, a failed update resets closing, keeps the resume mark, and a manual message clears it", async () => {
    let checks = 0;
    const h = await testHost({ outside: { unresumableTerminalsOpen: () => ++checks > 1 } });
    try {
      h.host.settings.set([["auto_resume_on_startup", true]], false);
      const thread = h.add();
      h.host.sessions.deliver(thread.id, newMessage("work on it"), false);
      await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), { timeout: 20_000, interval: 20 });
      expect(h.host.db.thread(thread.id)?.status).toBe("working");
      expect(await outcome(h.host.sessions.prepareUpdate)).toMatchObject({ message: UPDATE_TERMINALS });
      expect(h.host.sessions.closing).toBe(false);
      expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);
      expect(h.host.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: HOST_STOPPED });
      h.host.sessions.deliver(thread.id, newMessage("carry on"), false);
      await vi.waitFor(() => expect(h.agents[1]?.prompts).toHaveLength(1), { timeout: 20_000, interval: 20 });
      expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
      expect(h.agents[1]?.promptText(0)).toContain("carry on");
    } finally {
      await h.close();
    }
  });

  it("says when a session is still saving after the deadline", async () => {
    const { sessions, made } = setup();
    const [a, b] = [row(), row()];
    sessions.start(a.id);
    sessions.start(b.id);
    made[0]!.ended.send(true);
    expect(await Effect.runPromise(sessions.stop([a.id, "not running"], 20))).toBe(true);
    expect(await Effect.runPromise(sessions.stopAll(20))).toBe(false);
  });

  it("a notice goes through the session that runs, or straight into the store", () => {
    const { sessions, made } = setup();
    const { id } = row();
    sessions.addNotice(id, "first");
    expect(db.entries(id)).toMatchObject([{ Notice: { text: "first" } }]);
    sessions.start(id);
    sessions.addNotice(id, "second");
    expect(made[0]?.told).toEqual([{ type: "notice", text: "second" }]);
    expect(db.entries(id)).toHaveLength(1);
  });
});

describe("holds and watched messages", () => {
  it("count", () => {
    const holds = new QueueHoldCounts();
    holds.hold("t");
    holds.hold("t");
    holds.release("t");
    expect(holds.held("t")).toBe(true);
    holds.release("t");
    holds.release("t");
    expect(holds.held("t")).toBe(false);
  });

  it("keep only what someone watches", () => {
    const sends = new WatchedSends();
    sends.note("m", 1);
    expect(sends.sentAt("m")).toBeNull();
    sends.watch("m");
    sends.note("m", 0);
    expect(sends.sentAt("m")).toBe(0);
    sends.unwatch("m");
    expect(sends.sentAt("m")).toBeNull();
  });
});

describe("linked hosts", () => {
  const peer = (hostId: string, viaHostId: string) => ({ hostId, hostName: hostId, address: "a", viaHostId, reachable: true });

  it("a host two of them name stays with the first while that one is linked", () => {
    const linked = new Set(["first", "second"]);
    const book = new PeerBook((id) => linked.has(id));
    expect(book.recordDiscovered(peer("x", "first"))).toBe(true);
    expect(book.recordDiscovered(peer("x", "first"))).toBe(false);
    expect(book.recordDiscovered(peer("x", "second"))).toBe(false);
    linked.delete("first");
    expect(book.recordDiscovered(peer("x", "second"))).toBe(true);
  });

  it("forgetting one forgets those heard of through it", () => {
    const book = new PeerBook(() => true);
    book.recordDiscovered(peer("x", "gone"));
    book.recordDiscovered(peer("y", "stays"));
    const device = { id: "d", current: true } as Device;
    expect([book.recordClients("x", [device]), book.recordClients("x", [device])]).toEqual([true, false]);
    expect(book.clientsOf("x")).toMatchObject([{ current: false }]);
    book.forget("gone");
    expect(book.discovered.map((known) => known.hostId)).toEqual(["y"]);
    expect(book.clientsOf("x")).toEqual([]);
    expect([book.recordMachine("x", null), book.recordMachine("x", "laptop"), book.recordMachine("x", "laptop")]).toEqual([false, true, false]);
  });
});

describe("attachments", () => {
  it("are sent as an image or a link, and refused once their file is gone", async () => {
    const attachments = new Attachments(db, folder);
    mkdirSync(attachments.folder);
    const { id } = row();
    writeFileSync(attachments.path("aa"), "png");
    writeFileSync(attachments.path("bb"), "text");
    db.addAttachment("image", "aa", "a.png", "image/png", 3);
    db.addAttachment("file", "bb", "b.txt", "text/plain", 4);
    expect(attachments.check(["image", "file"])).toBeNull();
    expect(attachments.check(["image", "unknown"])).toMatchObject({ code: "not_found" });
    expect(await outcome(attachments.block("image", id))).toEqual({ type: "image", mimeType: "image/png", data: "cG5n" });
    expect(await outcome(attachments.block("file", id))).toMatchObject({ type: "resource_link", name: "b.txt", uri: expect.stringMatching(/^file:\/\/\/.*\/blobs\/bb$/) });
    rmSync(attachments.path("aa"));
    expect(attachments.check(["image"])).toMatchObject({ code: "not_found" });
    expect(await outcome(attachments.block("image", id))).toBeNull();
    expect(dirname(attachments.path("aa"))).toBe(attachments.folder);
  });
});

describe("the agents", () => {
  const setup = (probe: () => Effect.Effect<{ models: { efforts: null; id: string; name: string }[]; modes: [string, string][] }, ReturnType<typeof failure>>) => {
    const events: Event[] = [];
    let probes = 0;
    const settings = new SettingsService(db, { publish: () => undefined, wakeLock: () => undefined, recordChange: () => undefined, harnessesChanged: () => undefined, mcpConfigChanged: () => undefined });
    const adapters = [testAdapter("claude"), testAdapter("codex", { server: Effect.fail(failure("Codex is not installed.")) })];
    const make = (fork: (effect: Effect.Effect<unknown>) => void, fakeAgent = false) =>
      new Harnesses({
        adapters,
        settings,
        publish: (event) => void events.push(event),
        fork,
        fakeAgent,
        signIn: { reading: () => Effect.succeed(AUTH_UNKNOWN), last: () => AUTH_UNKNOWN, forget: () => undefined },
        probe: (adapter) => (adapter.harness === "claude" ? Effect.suspend(() => (probes++, probe())) : Effect.fail(failure("no"))),
      });
    return { make, events, settings, probes: () => probes };
  };
  const catalog = { models: ["default", "opus"].map((id) => ({ efforts: null, id, name: id })), modes: [] };

  it("show the models they reported, and none while they cannot run", async () => {
    const { make, settings } = setup(() => Effect.succeed(catalog));
    const agents = make(run, true);
    agents.refreshModelsOf("claude");
    await expect.poll(() => settings.current.claude_models.length).toBe(2);
    const [claude] = await Effect.runPromise(agents.look);
    expect(claude).toMatchObject({ harness: "claude", problem: null, models: [{ id: "opus", name: "opus" }] });
    const real = await Effect.runPromise(make(run).look);
    expect(real[1]).toMatchObject({ harness: "codex", problem: "Codex is not installed.", models: [] });
  });

  it("are asked again after a failure, with growing pauses, and recover later", async () => {
    let healthy = false;
    const { make, probes, settings } = setup(() =>
      healthy ? Effect.succeed(catalog) : Effect.fail(failure("offline")),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const agents = make((effect) => void Effect.runForkWith(services)(effect));
        agents.refreshModelsOf("claude");
        for (const [seconds, asked] of [
          [14, 1],
          [1, 2],
          [29, 2],
          [1, 3],
          [59, 3],
          [1, 4],
          [119, 4],
          [1, 5],
          [119, 5],
          [1, 6],
          [119, 6],
        ] as const) {
          yield* TestClock.adjust(`${seconds} seconds`);
          for (let turn = 0; turn < 5; turn++) yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
          expect([seconds, probes()]).toEqual([seconds, asked]);
        }
        const failed = (yield* agents.look)[0]!;
        expect(failed).toMatchObject({ problem: null, modelsError: "offline", models: [] });
        // The pause is capped at two minutes and the retries do not stop, so a slow machine recovers on its own.
        healthy = true;
        yield* TestClock.adjust("1 second");
        for (let turn = 0; turn < 5; turn++) yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
        expect(probes()).toBe(7);
        expect(settings.current.claude_models.map((model) => model.id)).toEqual(["default", "opus"]);
        const recovered = (yield* agents.look)[0]!;
        expect(recovered).toMatchObject({ problem: null, modelsError: null, models: [{ id: "opus", name: "opus" }] });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
