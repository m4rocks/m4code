import { describe, expect, it } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { HostMirror } from "./host-link.ts";

const row = (id: string, status: "working" | "idle" | "needsYou" | "starting") => ({ id, title: `T ${id}`, status });
const thread = (id: string, status: "working" | "idle" | "needsYou" | "starting") => ({ type: "thread", seq: 1, thread: row(id, status) }) as unknown as Event;

describe("HostMirror", () => {
  it("names the working, needsYou and starting sessions as rows come, change and go", () => {
    const mirror = new HostMirror();
    mirror.welcome({ threads: [row("a", "working"), row("b", "needsYou"), row("c", "starting"), row("d", "idle")], settings: {} });
    expect(mirror.state).toEqual({ working: ["T a", "T b", "T c"], closeToTray: true, autoResumeOnStartup: false });
    expect(mirror.event(thread("d", "working"))).toBe(true);
    expect(mirror.state.working).toEqual(["T a", "T b", "T c", "T d"]);
    mirror.event({ type: "threadRemoved", seq: 2, id: "a" });
    mirror.event(thread("b", "idle"));
    mirror.event(thread("c", "idle"));
    mirror.event(thread("d", "idle"));
    expect(mirror.state.working).toEqual([]);
  });

  it("follows the close-to-tray and auto-resume settings and leaves other events alone", () => {
    const mirror = new HostMirror();
    mirror.event({ type: "settings", settings: { close_to_tray: false, auto_resume_on_startup: true } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([false, true]);
    expect(mirror.event({ type: "usage", windows: [] })).toBe(false);
    mirror.welcome({ threads: [], settings: { close_to_tray: true, auto_resume_on_startup: true } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([true, true]);
    mirror.event({ type: "settings", settings: { close_to_tray: true, auto_resume_on_startup: false } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([true, false]);
  });
});
