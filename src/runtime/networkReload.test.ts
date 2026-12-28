import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function reloadEnv(id: string) {
  return { id, status: "open" as const, access: "full" as const, peers: [], welcome: null, claims: {}, openSince: 0 };
}

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("network decisions across a reload", () => {
  it("an answer survives a reload: X stays controlled and A full", async () => {
    localStorage.setItem(
      "m4code.hosts",
      JSON.stringify({
        hosts: [],
        dismissedPeerIds: [],
        pendingJoins: [],
        vouched: {},
        controlled: ["x"],
      }),
    );
    vi.resetModules();
    const { useHosts } = await import("./hosts");
    expect(useHosts.getState().controlled).toEqual(["x"]);
    const { accessIn } = await import("./networkState");
    const environments = { a: reloadEnv("a"), x: reloadEnv("x") };
    expect(accessIn(environments, "a")).toBe("full");
    expect(accessIn(environments, "x")).toBe("controlled");
  });

  it("O offline after a reload still vouches for its real peer", async () => {
    localStorage.setItem(
      "m4code.hosts",
      JSON.stringify({
        hosts: [],
        dismissedPeerIds: [],
        pendingJoins: [],
        vouched: { owner: ["carrier"] },
        controlled: [],
      }),
    );
    vi.resetModules();
    const { useHosts } = await import("./hosts");
    expect(useHosts.getState().vouched).toEqual({ owner: ["carrier"] });
  });

  it("tolerates old stored data, including the previous model's keys", async () => {
    localStorage.setItem(
      "m4code.hosts",
      JSON.stringify({
        hosts: [{ id: "h", name: "H", url: "ws://h:8734/ws", token: "t" }],
        dismissedPeerIds: ["d"],
        pendingJoins: [{ hostId: "p", access: "controlled" }],
        controlledIds: { legacy: "owner" },
        settled: { legacy: true },
        trusted: ["legacy-owner"],
        settledBy: { legacy: "legacy-owner" },
      }),
    );
    vi.resetModules();
    const { useHosts } = await import("./hosts");
    expect(useHosts.getState().hosts).toHaveLength(1);
    expect(useHosts.getState().dismissedPeerIds).toEqual(["d"]);
    expect(useHosts.getState().pendingJoins).toEqual([{ hostId: "p", access: "controlled" }]);
    expect(useHosts.getState().vouched).toEqual({});
    expect(useHosts.getState().controlled).toEqual([]);
  });

  it("tolerates old stored data without any network keys", async () => {
    localStorage.setItem(
      "m4code.hosts",
      JSON.stringify({ hosts: [], dismissedPeerIds: [], pendingJoins: [] }),
    );
    vi.resetModules();
    const { useHosts } = await import("./hosts");
    expect(useHosts.getState().vouched).toEqual({});
    expect(useHosts.getState().controlled).toEqual([]);
  });
});
