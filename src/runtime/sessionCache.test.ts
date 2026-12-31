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

  it("sees external storage writes and clears on the next read, without a storage event", async () => {
    const { pendingCloses } = await import("./sessionCache");
    const first = { id: "t1", closedAt: 5, lastActivity: 1 };
    const second = { id: "t2", closedAt: 6, lastActivity: 2 };
    expect(pendingCloses("away")).toEqual([]);

    localStorage.setItem("m4code.closes.away", JSON.stringify([first]));
    expect(pendingCloses("away")).toEqual([first]);

    localStorage.setItem("m4code.closes.away", JSON.stringify([second]));
    expect(pendingCloses("away")).toEqual([second]);

    localStorage.removeItem("m4code.closes.away");
    expect(pendingCloses("away")).toEqual([]);

    const legacy = { id: "t3", closedAt: 7, lastActivity: 3 };
    expect(pendingCloses("old")).toEqual([]);
    localStorage.setItem("m4code.archives.old", JSON.stringify([legacy]));
    expect(pendingCloses("old")).toEqual([legacy]);
  });

  it("does not pretend a close was saved when setItem throws, so a retry saves it", async () => {
    const { acceptChange, pendingCloses } = await import("./sessionCache");
    const edit = { hostId: "away", id: "t1", guard: 1, order: 1, op: "a", closedAt: 5, snoozedUntil: null, lastActivity: 1 };
    expect(pendingCloses("away")).toEqual([]);

    const original = localStorage.setItem.bind(localStorage);
    let fail = true;
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (fail) {
        fail = false;
        throw new Error("quota exceeded");
      }
      original(key, value);
    });
    try {
      expect(() => acceptChange(edit)).toThrow("quota exceeded");
      // The cache must not claim the failed write: the queue still reads as empty.
      expect(pendingCloses("away")).toEqual([]);
      expect(localStorage.getItem("m4code.closes.away")).toBeNull();

      expect(acceptChange(edit)).toBe(true);
      expect(pendingCloses("away")).toEqual([edit]);
      expect(JSON.parse(localStorage.getItem("m4code.closes.away") ?? "[]")).toEqual([edit]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("preserves an external write made without a storage event when accepting another close", async () => {
    const { acceptChange, pendingCloses } = await import("./sessionCache");
    expect(pendingCloses("away")).toEqual([]);

    const external = { id: "t-ext", closedAt: 9, lastActivity: 1 };
    localStorage.setItem("m4code.closes.away", JSON.stringify([external]));

    const edit = { hostId: "away", id: "t2", guard: 1, order: 1, op: "b", closedAt: 6, snoozedUntil: null, lastActivity: 2 };
    expect(acceptChange(edit)).toBe(true);
    expect(pendingCloses("away")).toEqual([external, edit]);
    expect(JSON.parse(localStorage.getItem("m4code.closes.away") ?? "[]")).toEqual([external, edit]);
  });

  it("does not cache an empty pending queue after a storage exception", async () => {
    const { pendingCloses } = await import("./sessionCache");
    const row = { id: "t1", closedAt: 5, lastActivity: 1 };
    localStorage.setItem("m4code.closes.away", JSON.stringify([row]));
    const get = vi.spyOn(localStorage, "getItem");
    get.mockImplementationOnce(() => {
      throw new Error("storage denied");
    });
    try {
      expect(pendingCloses("away")).toEqual([]);
    } finally {
      get.mockRestore();
    }
    expect(pendingCloses("away")).toEqual([row]);
  });
});
