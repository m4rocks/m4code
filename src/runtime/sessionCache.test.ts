import { afterEach, describe, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("remembered session cache", () => {
  it("keeps valid sessions when another cached entry is malformed", async () => {
    const valid = { id: "ok", status: "idle", closedAt: null };
    localStorage.setItem("m4code.sessions", JSON.stringify({
      away: { name: "Away", threads: [null, 42, valid] },
    }));
    vi.resetModules();

    const { rememberedHosts } = await import("./sessionCache");

    expect(rememberedHosts().away?.threads).toEqual([valid]);
  });
});
