import { describe, expect, it } from "vite-plus/test";

import { onScreen, readTauriState, readWindowState, scaled, type WindowState } from "./window-state.ts";

const tauri = (main: object) => JSON.stringify({ main: { width: 1920, height: 1200, x: -8, y: -8, prev_x: 100, prev_y: 50, maximized: false, visible: false, decorated: false, fullscreen: false, ...main } });
const screen = [{ x: 0, y: 0, width: 1920, height: 1080 }];

describe("window state", () => {
  it("takes Tauri's place, or the one before it was maximized", () => {
    expect(readTauriState(tauri({}))).toEqual({ position: { x: -8, y: -8 }, width: 1920, height: 1200, maximized: false, fullscreen: false });
    expect(readTauriState(tauri({ maximized: true }))).toMatchObject({ position: { x: 100, y: 50 }, maximized: true });
  });

  it("ignores a file that says nothing", () => {
    for (const text of ["", "{", "{}", "null", '{"main":{}}', tauri({ width: 0 })]) expect(readTauriState(text)).toBeNull();
    expect(readWindowState('{"width":800}')).toBeNull();
  });

  it("turns physical pixels into the screen's own", () => {
    const state = readTauriState(tauri({}))!;
    expect(scaled(state, (r) => ({ x: r.x / 2, y: r.y / 2, width: r.width / 2, height: r.height / 2 }))).toMatchObject({
      position: { x: -4, y: -4 },
      width: 960,
      height: 600,
    });
  });

  it("drops a place no monitor shows and keeps the window no smaller than its minimum", () => {
    const state: WindowState = { position: { x: 4000, y: 0 }, width: 100, height: 100, maximized: false, fullscreen: false };
    expect(onScreen(state, screen)).toMatchObject({ position: null, width: 640, height: 420 });
    expect(onScreen({ ...state, position: { x: -500, y: 10 } }, screen).position).toEqual({ x: -500, y: 10 });
    expect(onScreen({ ...state, position: { x: -640, y: 10 } }, screen).position).toBeNull();
  });
});
