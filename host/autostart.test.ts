import { randomUUID } from "node:crypto";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { desktopEntry, execQuote, launchAgent, windowsLogin } from "./autostart.ts";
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

  it("writes the entries the Rust app wrote", () => {
    expect(desktopEntry("/opt/m4code")).toBe(
      '[Desktop Entry]\nType=Application\nName=m4code Dev\nExec="/opt/m4code" --hidden\nIcon=m4code\nX-GNOME-Autostart-enabled=true\n',
    );
    expect(launchAgent("rocks.m4.code", "/A&B/<m>")).toContain("<array><string>/A&amp;B/&lt;m&gt;</string><string>--hidden</string></array>");
  });

  it("adds and removes the Run value, under a scratch key", { timeout: 30_000 }, async () => {
    if (process.platform !== "win32") return;
    const key = `HKCU\\Software\\m4code-test-${randomUUID()}`;
    const reg = `${process.env["SystemRoot"]}\\System32\\reg.exe`;
    const query = () => Effect.runPromise(run(reg, ["query", key, "/v", "m4code Dev"]));
    try {
      await Effect.runPromise(windowsLogin(false, "x", key));
      const exe = "C:\\Program Files\\A & B é\\m4code.exe";
      await Effect.runPromise(windowsLogin(true, exe, key));
      const value = (await query()).stdout.toString("latin1");
      expect(value).toContain("REG_SZ");
      expect(value).toContain('"C:\\Program Files\\A & B ');
      expect(value).toContain('m4code.exe" --hidden');
      await Effect.runPromise(windowsLogin(false, exe, key));
      expect((await query()).code).not.toBe(0);
    } finally {
      await Effect.runPromise(run(reg, ["delete", key, "/f"]));
    }
  });
});
