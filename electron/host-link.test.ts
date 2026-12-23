import { describe, expect, it } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { HostMirror } from "./host-link.ts";

const row = (id: string, status: "working" | "idle" | "needsYou") => ({ id, title: `T ${id}`, status });
const thread = (id: string, status: "working" | "idle") => ({ type: "thread", seq: 1, thread: row(id, status) }) as unknown as Event;

describe("HostMirror", () => {
  it("names the working sessions as rows come, change and go", () => {
    const mirror = new HostMirror();
    mirror.welcome({ threads: [row("a", "working"), row("b", "needsYou")], settings: {} });
    expect(mirror.state).toEqual({ working: ["T a"], closeToTray: true });
    expect(mirror.event(thread("b", "working"))).toBe(true);
    expect(mirror.state.working).toEqual(["T a", "T b"]);
    mirror.event({ type: "threadRemoved", seq: 2, id: "a" });
    mirror.event(thread("b", "idle"));
    expect(mirror.state.working).toEqual([]);
  });

  it("follows the close-to-tray setting and leaves other events alone", () => {
    const mirror = new HostMirror();
    mirror.event({ type: "settings", settings: { close_to_tray: false } });
    expect(mirror.state.closeToTray).toBe(false);
    expect(mirror.event({ type: "usage", windows: [] })).toBe(false);
    mirror.welcome({ threads: [], settings: { close_to_tray: true } });
    expect(mirror.state.closeToTray).toBe(true);
  });
});
