import { describe, expect, it, vi } from "vite-plus/test";

import { identityOf, registersScheme } from "./identity.ts";
import { menuTemplate } from "./menu.ts";
import { RecoveryBudget } from "./recovery.ts";
import { lettering, trayTooltip } from "./tray.ts";
import { ENDPOINT, PUBLIC_KEY, updateFeed } from "./update/config.ts";

vi.mock("electron", () => ({}));

describe("identity", () => {
  it("is a dev build unless the build says otherwise, and a spike never passes for the real app", () => {
    expect(identityOf("1", "")).toMatchObject({ name: "m4code", appId: "rocks.m4.code", scheme: "m4code" });
    expect(identityOf("", "")).toMatchObject({ name: "m4code Dev", appId: "rocks.m4.code.dev", scheme: "m4code-dev" });
    expect(identityOf("1", "spike")).toMatchObject({ name: "m4code Spike", appId: "rocks.m4.code.spike", scheme: "m4code-spike" });
  });

  it("claims the link scheme only for an installed release or an unpackaged dev build", () => {
    expect(registersScheme(identityOf("1", ""), true)).toBe(true);
    expect(registersScheme(identityOf("1", ""), false)).toBe(false);
    expect(registersScheme(identityOf("", ""), false)).toBe(true);
    expect(registersScheme(identityOf("", ""), true)).toBe(false);
    expect(registersScheme(identityOf("", "spike"), true)).toBe(false);
    expect(registersScheme(identityOf("", "spike"), false)).toBe(false);
  });
});

describe("the update feed", () => {
  const release = identityOf("1", "");

  it("is the release's for a packaged release, whatever it was built to try", () => {
    expect(updateFeed(release, true, "http://evil", "key")).toEqual({ endpoint: ENDPOINT, publicKey: PUBLIC_KEY, loopback: false });
  });

  it("is the test one only for a spike that was built with both", () => {
    const spike = identityOf("", "spike");
    expect(updateFeed(spike, false, "http://test", "key")).toEqual({ endpoint: "http://test", publicKey: "key", loopback: true });
    expect(() => updateFeed(spike, true, "http://test", "")).toThrow("installed desktop build");
    expect(() => updateFeed(identityOf("", ""), true, "http://test", "key")).toThrow("installed desktop build");
    expect(() => updateFeed(release, false)).toThrow("installed desktop build");
  });
});

describe("recovery", () => {
  it("allows three in a minute, waiting longer each time, and again once the minute has passed", () => {
    const budget = new RecoveryBudget();
    expect([0, 5_000, 10_000, 15_000].map((now) => budget.next(now, 250))).toEqual([250, 500, 1000, null]);
    expect(budget.next(60_000, 250)).toBe(1000);
  });
});

describe("tray and menu", () => {
  it("counts the running sessions", () => {
    expect([0, 1, 3].map((n) => trayTooltip("m4code", n))).toEqual(["m4code", "m4code: 1 session running", "m4code: 3 sessions running"]);
  });

  it("keeps only the white lettering of the tile", () => {
    const tile = [18, 18, 18, 255, 255, 255, 255, 255, 255, 255, 255, 0];
    expect([...lettering(Uint8Array.from(tile))]).toEqual([0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0]);
  });

  it("gives macOS a menu with no zoom items, and other systems none", () => {
    expect(menuTemplate("win32", "m4code", false)).toBeNull();
    const menu = JSON.stringify(menuTemplate("darwin", "m4code", false));
    expect(menu).toContain('"editMenu"');
    expect(menu).not.toMatch(/zoomIn|zoomOut|resetZoom|viewMenu|toggleDevTools/);
  });

  it("leaves Cmd+W to the renderer: the File menu closes the window on Cmd+Shift+W", () => {
    const menu = menuTemplate("darwin", "m4code", false);
    const file = menu?.find((item) => item.label === "File");
    expect(file?.submenu).toEqual([{ role: "close", accelerator: "CmdOrCtrl+Shift+W" }]);
  });
});
