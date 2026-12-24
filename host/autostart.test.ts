import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { appLaunch, desktopEntry, execQuote, isSpike, launchAgent, set, windowsLogin } from "./autostart.ts";
import { run } from "./platform/command.ts";

describe("autostart", () => {
  it("quotes the program path and refuses special characters", () => {
    expect(execQuote("/opt/m4 code/m4code")).toBe('"/opt/m4 code/m4code"');
    for (const bad of ["/opt/$HOME/m4code", "/opt/100%/m4code", '/a"b', "/a`b", "/a\\b"]) {
      expect(() => execQuote(bad)).toThrow(
        `m4code cannot register itself from ${bad}: move it to a folder without quotes, $, % or \\ in its path.`,
      );
    }
  });

  it("gives Electron the app when it is not packaged, and never registers it alone", () => {
    const packaged = join("opt", "resources", "app.asar", "out", "host.mjs");
    expect(appLaunch(packaged, "/opt/m4code")).toEqual({ program: "/opt/m4code", args: [] });
    expect(appLaunch(join("repo", "out", "host.mjs"), "electron")).toEqual({ program: "electron", args: [join("repo", "out", "main.mjs")] });
    for (const script of [join("repo", "host", "main.ts"), ""]) expect(() => appLaunch(script, "electron")).toThrow("Only the desktop app");
  });

  it("writes the entries the Rust app wrote", () => {
    expect(desktopEntry({ program: "/opt/m4code", args: [] })).toBe(
      '[Desktop Entry]\nType=Application\nName=m4code Dev\nExec="/opt/m4code" --hidden\nIcon=m4code\nX-GNOME-Autostart-enabled=true\n',
    );
    expect(launchAgent("rocks.m4.code", { program: "/A&B/<m>", args: [] })).toContain("<array><string>/A&amp;B/&lt;m&gt;</string><string>--hidden</string></array>");
    const dev = { program: "/e/electron", args: ["/my repo/out/main.mjs"] };
    expect(desktopEntry(dev)).toContain('Exec="/e/electron" "/my repo/out/main.mjs" --hidden\n');
    expect(launchAgent("x", dev)).toContain("<string>/e/electron</string><string>/my repo/out/main.mjs</string><string>--hidden</string>");
  });

  it("never lets a spike change the machine's sign-in entries", async () => {
    expect(isSpike("spike")).toBe(true);
    expect(isSpike("")).toBe(false);
    expect(isSpike(undefined)).toBe(false);
    // The host runs with the build's flavor, so prove the guard itself holds for a spike.
    const previous = process.env["M4CODE_FLAVOR"];
    process.env["M4CODE_FLAVOR"] = "spike";
    try {
      await expect(Effect.runPromise(set(true))).rejects.toThrow("The spike build does not register itself at sign-in.");
      await expect(Effect.runPromise(set(false))).resolves.toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env["M4CODE_FLAVOR"];
      else process.env["M4CODE_FLAVOR"] = previous;
    }
  });

  it("adds and removes the Run value, under a scratch key", { timeout: 30_000 }, async () => {
    if (process.platform !== "win32") return;
    const key = `HKCU\\Software\\m4code-test-${randomUUID()}`;
    const reg = `${process.env["SystemRoot"]}\\System32\\reg.exe`;
    const query = () => Effect.runPromise(run(reg, ["query", key, "/v", "m4code Dev"]));
    try {
      await Effect.runPromise(windowsLogin(null, key));
      const exe = "C:\\Program Files\\A & B é\\m4code.exe";
      await Effect.runPromise(windowsLogin({ program: exe, args: ["C:\\my repo\\out\\main.mjs"] }, key));
      const value = (await query()).stdout.toString("latin1");
      expect(value).toContain("REG_SZ");
      expect(value).toContain('"C:\\Program Files\\A & B ');
      expect(value).toContain('m4code.exe" "C:\\my repo\\out\\main.mjs" --hidden');
      await Effect.runPromise(windowsLogin(null, key));
      expect((await query()).code).not.toBe(0);
    } finally {
      await Effect.runPromise(run(reg, ["delete", key, "/f"]));
    }
  });
});
