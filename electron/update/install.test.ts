import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { testKey } from "../test/sign.ts";
import { bundleOf, keepPrevious, privilegedCommand, replaceBundle } from "./install-mac.ts";
import { Updater, type UpdaterNeeds } from "./updater.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function apps() {
  const root = mkdtempSync(join(tmpdir(), "m4code-bundles-"));
  folders.push(root);
  const app = (name: string, mark: string) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "mark"), mark);
    return join(root, name);
  };
  const mark = (path: string) => readFileSync(join(path, "mark"), "utf8");
  return { root, app, mark };
}

describe("the Mac swap", () => {
  it("moves the new app in and keeps the old one until then", async () => {
    const { root, app, mark } = apps();
    const [target, staged] = [app("m4code.app", "old"), app("new.app", "new")];
    await replaceBundle(target, staged, join(root, "previous.app"));
    expect(mark(target)).toBe("new");
    expect(mark(join(root, "previous.app"))).toBe("old");
  });

  it("puts the old app back when the new one cannot be moved in", async () => {
    const { root, app, mark } = apps();
    const target = app("m4code.app", "old");
    await expect(replaceBundle(target, join(root, "missing.app"), join(root, "previous.app"))).rejects.toThrow("ENOENT");
    expect(mark(target)).toBe("old");
  });

  it("keeps a previous app that did not get back, never over something else", async () => {
    const { root, app, mark } = apps();
    const target = join(root, "m4code.app");
    const home = join(root, "home");
    mkdirSync(home);
    const backup = app("previous.app", "old");
    const kept = await keepPrevious(target, backup, home);
    expect(kept).toBe(join(root, "m4code (previous version).app"));
    expect(mark(kept!)).toBe("old");

    const second = app("second.app", "older");
    expect(await keepPrevious(target, second, home)).toBe(join(home, "m4code (previous version).app"));
    const third = app("third.app", "oldest");
    expect(await keepPrevious(target, third, home)).toBe(third);

    await rename(third, target);
    expect(await keepPrevious(target, app("fourth.app", "x"), home)).toBeNull();
  });

  it("quotes paths for the administrator's shell", () => {
    const command = privilegedCommand("/Applications/it's.app", "/tmp/new.app", "/tmp/old.app");
    expect(command).toContain(`mv -f '/Applications/it'\\''s.app' '/tmp/old.app'`);
    expect(command).toContain(`'/tmp/new.app' '/Applications/it'\\''s.app' 2>/dev/null`);
  });

  it("replaces only an app bundle that stays where it is", () => {
    expect(bundleOf("/Applications/m4code.app/Contents/MacOS/m4code")).toBe("/Applications/m4code.app");
    expect(() => bundleOf("/usr/local/bin/electron")).toThrow("app bundle");
    expect(() => bundleOf("/private/var/x/AppTranslocation/1/d/m4code.app/Contents/MacOS/m4code")).toThrow("Applications");
  });
});

describe("Updater", () => {
  const key = testKey();
  const file = Buffer.from("MZ installer");
  const feed = { version: "2.0.0", platforms: { w: { url: "https://x/a", signature: key.sign(file, "2.0.0") } } };

  function updater(over: Partial<UpdaterNeeds> = {}) {
    const steps: string[] = [];
    const fetched: string[] = [];
    const needs: UpdaterNeeds = {
      source: () => ({
        endpoint: "https://x/latest.json",
        publicKey: key.publicKey,
        current: "1.0.0",
        targets: ["w"],
        fetch: async (url) => {
          fetched.push(url as string);
          return new Response((url as string).endsWith(".json") ? JSON.stringify(feed) : file);
        },
      }),
      stopForUpdate: async () => {
        steps.push("stop");
        return async () => void steps.push("start");
      },
      install: async () => void steps.push("install"),
      restart: () => void steps.push("restart"),
      ...over,
    };
    return { updater: new Updater(needs), steps, fetched };
  }

  it("downloads once, then installs with the host stopped", async () => {
    const { updater: it, steps, fetched } = updater();
    await expect(it.install()).rejects.toThrow("Check for updates again");
    expect(await Promise.all([it.check(), it.check()])).toEqual(["2.0.0", "2.0.0"]);
    expect(await it.check()).toBe("2.0.0");
    // Rechecks the feed on a later check, but downloads the same version's binary only once.
    expect(fetched).toEqual(["https://x/latest.json", "https://x/a", "https://x/latest.json"]);
    await it.install();
    expect(steps).toEqual(["stop", "install", "restart"]);
  });

  it("starts the host again when the install fails, and keeps the download", async () => {
    const install = vi.fn(async () => {
      throw new Error("no room");
    });
    const { updater: it, steps } = updater({ install });
    await it.check();
    await expect(it.install()).rejects.toThrow("no room");
    expect(steps).toEqual(["stop", "start"]);
    await expect(it.install()).rejects.toThrow("no room");
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("installs nothing while sessions run", async () => {
    const { updater: it, steps } = updater({
      stopForUpdate: async () => {
        throw new Error("Stop the active sessions first.");
      },
    });
    await it.check();
    await expect(it.install()).rejects.toThrow("active sessions");
    expect(steps).toEqual([]);
  });
});
