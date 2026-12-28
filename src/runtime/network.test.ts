import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { NetworkAccess, NetworkMember } from "@/protocol/NetworkMember";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Welcome } from "@/protocol/Welcome";

import { api } from "./api";
import { clientId, useHosts } from "./hosts";
import { lazyToast } from "./lazyToast";
import {
  accessConflicts,
  accessOf,
  fullHost,
  handleMemberJoined,
  joinNetwork,
  removeFromNetwork,
  setAccess,
  settleAccess,
  startNetwork,
  unjoinedHosts,
} from "./network";
import type { PeerClaim } from "./networkState";
import type { EnvironmentState } from "./store";
import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock("@/shell/commands/registry", () => ({ runCommand: mocks.runCommand }));

const claim = (access: NetworkAccess, since = Date.now()): PeerClaim => ({ access, since });

function env(id: string, overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id,
    name: id,
    url: "",
    address: null,
    isLocal: false,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    access: "full",
    claims: {},
    openSince: 0,
    ...overrides,
  };
}

function peer(hostId: string, overrides: Partial<PeerSummary> = {}): PeerSummary {
  return {
    hostId,
    hostName: hostId,
    address: "",
    linked: false,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    clients: [],
    threads: [],
    ...overrides,
  };
}

function welcome(id: string, options: { address?: string | null; capabilities?: string[] } = {}): Welcome {
  return {
    host: {
      environmentId: id,
      hostName: id,
      address: options.address ?? null,
      protocolVersion: 2,
      version: "1.0.0",
      capabilities: options.capabilities ?? [],
      pairingOpen: false,
      machine: null,
    },
    home: "",
    projects: [],
    threads: [],
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    seq: 1,
  };
}

function saved(id: string, name = id, url = `ws://${id}:8734/ws`) {
  return { id, name, url, token: "t" };
}

function resetHosts() {
  useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
}

let stopNetwork: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const stop = startNetwork();
  stop();
  stopNetwork = null;
  mocks.runCommand.mockReset();
  resetHosts();
  localStorage.clear();
  useAppStore.setState({ environments: {}, primaryHostId: null, threadHosts: {} });
});

afterEach(() => {
  stopNetwork?.();
  stopNetwork = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("accessOf", () => {
  it("shows a host named controlled by another connected host as controlled for access", () => {
    useAppStore.setState({
      environments: {
        accusing: env("accusing", { claims: { accused: claim("controlled", 100) } }),
        accused: env("accused", { claims: {} }),
      },
    });
    expect(accessOf("accused")).toBe("controlled");
    expect(accessOf("accusing")).toBe("full");
  });

  it("keeps a host's own controlled word and treats an old host without access as full", () => {
    useHosts.setState({ controlled: ["own"] });
    useAppStore.setState({
      environments: {
        own: env("own", { access: "controlled" }),
        old: env("old", { access: undefined }),
      },
    });
    expect(accessOf("own")).toBe("controlled");
    expect(accessOf("old")).toBe("full");
    expect(accessOf("missing")).toBe("full");
  });
});

describe("fullHost", () => {
  it("prefers the local host, then the primary, and leaves out the host named", () => {
    const local = env("local", { isLocal: true });
    const remote = env("remote");
    const controlled = env("controlled", { access: "controlled" });
    useHosts.setState({ controlled: ["controlled"] });
    useAppStore.setState({ environments: { remote, local, controlled }, primaryHostId: "remote" });
    expect(fullHost()).toBe("local");
    expect(fullHost("local")).toBe("remote");

    useHosts.setState({ controlled: ["controlled", "local"] });
    useAppStore.setState({
      environments: { local: { ...local, access: "controlled" }, remote, controlled },
      primaryHostId: "remote",
    });
    expect(fullHost()).toBe("remote");
    expect(fullHost("remote")).toBeNull();
  });
});

describe("unjoinedHosts", () => {
  it("lists connected hosts that neither list the other, skipping pending joins", () => {
    const anchor = env("anchor", { isLocal: true, access: "full" });
    const other = env("other");
    expect(unjoinedHosts({ anchor, other }, "anchor", [])).toEqual([{ anchorId: "anchor", hostId: "other" }]);
    expect(unjoinedHosts({ anchor: { ...anchor, peers: [peer("other", { linked: true })] }, other }, "anchor", [])).toEqual([]);
    expect(unjoinedHosts({ anchor, other: { ...other, peers: [peer("anchor", { linked: false })] } }, "anchor", [])).toEqual([]);
    expect(unjoinedHosts({ anchor, other }, "anchor", [{ hostId: "other", access: "full" }])).toEqual([]);
  });

  it("prefers the non-headless host as anchor when a headless anchor has no peers and only one other host exists", () => {
    const headless = env("headless", { isLocal: true, welcome: welcome("headless", { capabilities: ["headless"] }) });
    const desktop = env("desktop", { welcome: welcome("desktop") });
    expect(unjoinedHosts({ headless, desktop }, "headless", [])).toEqual([{ anchorId: "desktop", hostId: "headless" }]);
  });
});

describe("joinNetwork", () => {
  it("opens a full manual code on the host and links it from the anchor with the advertised address", async () => {
    const pairDevice = vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    const linkPeer = vi.spyOn(api, "linkPeer").mockResolvedValue(peer("laptop"));
    useHosts.setState({ hosts: [saved("laptop", "Laptop")] });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true, name: "Studio" }),
        laptop: env("laptop", {
          name: "Laptop",
          welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }),
        }),
      },
    });
    expect(await joinNetwork("laptop", "controlled")).toBe("joined");
    expect(pairDevice).toHaveBeenCalledWith("laptop", "full");
    expect(linkPeer).toHaveBeenCalledWith("https://laptop.tail.ts.net:8734", "123456", "controlled", "anchor");
    expect(useHosts.getState().pendingJoins).toEqual([]);
    expect(useHosts.getState().controlled).toContain("laptop");
  });

  it("falls back to the saved URL as an http origin when the welcome advertises no address", async () => {
    vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    const linkPeer = vi.spyOn(api, "linkPeer").mockResolvedValue(peer("laptop"));
    useHosts.setState({ hosts: [saved("laptop", "Laptop", "ws://100.64.0.9:8734/ws")] });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true }),
        laptop: env("laptop", { name: "Laptop", welcome: welcome("laptop") }),
      },
    });
    expect(await joinNetwork("laptop", "full")).toBe("joined");
    expect(linkPeer).toHaveBeenCalledWith("http://100.64.0.9:8734", "123456", "full", "anchor");
  });

  it("waits in pendingJoins when a host is not connected", async () => {
    const pairDevice = vi.spyOn(api, "pairDevice");
    useHosts.setState({ hosts: [saved("laptop")] });
    useAppStore.setState({ primaryHostId: "anchor", environments: { anchor: env("anchor", { isLocal: true }) } });
    expect(await joinNetwork("laptop", "full")).toBe("waiting");
    expect(pairDevice).not.toHaveBeenCalled();
    expect(useHosts.getState().pendingJoins).toEqual([{ hostId: "laptop", access: "full", anchorId: "anchor" }]);
  });

  it("waits when the anchor cannot reach the host", async () => {
    vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    vi.spyOn(api, "linkPeer").mockRejectedValue(new Error("Could not reach https://laptop.tail.ts.net:8734: ECONNREFUSED"));
    useHosts.setState({ hosts: [saved("laptop")] });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true }),
        laptop: env("laptop", { welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }) }),
      },
    });
    expect(await joinNetwork("laptop", "full")).toBe("waiting");
    expect(useHosts.getState().pendingJoins).toEqual([{ hostId: "laptop", access: "full", anchorId: "anchor" }]);
  });

  it("refuses controlled access for a host that already has linked peers", async () => {
    const pairDevice = vi.spyOn(api, "pairDevice");
    useHosts.setState({ hosts: [saved("laptop", "Laptop")] });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true }),
        laptop: env("laptop", { name: "Laptop", peers: [peer("friend", { linked: true })] }),
      },
    });
    await expect(joinNetwork("laptop", "controlled")).rejects.toThrow(
      "Laptop already belongs to a network with other computers. Remove it there first, or give it Full access.",
    );
    expect(pairDevice).not.toHaveBeenCalled();
  });

  it("retries pending joins with backoff and drops them once joined", async () => {
    const pairDevice = vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    const linkPeer = vi
      .spyOn(api, "linkPeer")
      .mockRejectedValueOnce(new Error("Could not reach https://laptop.tail.ts.net:8734: timed out"))
      .mockResolvedValueOnce(peer("laptop"));
    useHosts.setState({ hosts: [saved("laptop", "Laptop")], pendingJoins: [{ hostId: "laptop", access: "full" }] });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true }),
        laptop: env("laptop", { welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }) }),
      },
    });
    stopNetwork = startNetwork();
    await vi.advanceTimersByTimeAsync(0);
    expect(linkPeer).toHaveBeenCalledTimes(1);
    expect(useHosts.getState().pendingJoins).toEqual([{ hostId: "laptop", access: "full", anchorId: "anchor" }]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(linkPeer).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(linkPeer).toHaveBeenCalledTimes(2);
    expect(pairDevice).toHaveBeenCalledTimes(2);
    expect(useHosts.getState().pendingJoins).toEqual([]);
  });

  it("drops a pending join once the host is in the network", async () => {
    const linkPeer = vi.spyOn(api, "linkPeer");
    useHosts.setState({
      hosts: [saved("laptop")],
      pendingJoins: [{ hostId: "laptop", access: "full" }],
    });
    useAppStore.setState({
      primaryHostId: "anchor",
      environments: {
        anchor: env("anchor", { isLocal: true, peers: [peer("laptop", { linked: true })] }),
        laptop: env("laptop"),
      },
    });
    stopNetwork = startNetwork();
    await vi.waitFor(() => expect(useHosts.getState().pendingJoins).toEqual([]));
    expect(linkPeer).not.toHaveBeenCalled();
  });

  it("waits for the network it was to join, and never enters another one", async () => {
    const pairDevice = vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    const linkPeer = vi.spyOn(api, "linkPeer").mockResolvedValue(peer("laptop"));
    useHosts.setState({
      hosts: [saved("laptop"), saved("anchor"), saved("stranger"), saved("friend")],
      pendingJoins: [{ hostId: "laptop", access: "full", anchorId: "anchor" }],
    });
    const laptop = env("laptop", { welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }) });
    useAppStore.setState({ primaryHostId: "stranger", environments: { laptop, stranger: env("stranger"), anchor: env("anchor", { status: "offline" }) } });
    stopNetwork = startNetwork();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pairDevice).not.toHaveBeenCalled();
    // Another member of the anchor's own network will do.
    useAppStore.setState((state) => ({
      environments: { ...state.environments, friend: env("friend", { peers: [peer("anchor", { linked: true })] }) },
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(linkPeer.mock.calls.map((call) => call[3])).toEqual(["friend"]);
  });

  it("keeps its backoff while other computers only sync", async () => {
    vi.spyOn(api, "pairDevice").mockResolvedValue({ code: "123456", expiresAt: 0, url: "" });
    const linkPeer = vi.spyOn(api, "linkPeer").mockRejectedValue(new Error("Could not reach it: timed out"));
    useHosts.setState({ hosts: [saved("laptop")], pendingJoins: [{ hostId: "laptop", access: "full", anchorId: "anchor" }] });
    const anchor = env("anchor", { isLocal: true, peers: [peer("friend", { linked: true })] });
    const laptop = env("laptop", { welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }) });
    useAppStore.setState({ primaryHostId: "anchor", environments: { anchor, laptop } });
    stopNetwork = startNetwork();
    await vi.advanceTimersByTimeAsync(0);
    expect(linkPeer).toHaveBeenCalledTimes(1);
    useAppStore.setState({ environments: { laptop, anchor: { ...anchor, peers: [peer("friend", { linked: true, lastReachedAt: 5 })] } } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(linkPeer).toHaveBeenCalledTimes(1);
    useAppStore.setState({ environments: { laptop, anchor: { ...anchor, peers: [peer("friend", { linked: true, reachable: false })] } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(linkPeer).toHaveBeenCalledTimes(2);
  });

  it("a waiting user-chosen controlled join is settled at once", async () => {
    useAppStore.setState({ environments: { anchor: env("anchor", { isLocal: true }) }, primaryHostId: "anchor" });
    expect(await joinNetwork("laptop", "controlled")).toBe("waiting");
    expect(useHosts.getState().controlled).toContain("laptop");
    expect(accessOf("laptop")).toBe("controlled");
  });
});

describe("setAccess and removeFromNetwork", () => {
  it("asks a full host, lowers or raises belief, and complains when there is no full host", async () => {
    const setPeerAccess = vi.spyOn(api, "setPeerAccess").mockResolvedValue(null);
    useAppStore.setState({ environments: { only: env("only", { isLocal: true }) }, primaryHostId: "only" });
    await expect(setAccess("only", "full")).rejects.toThrow("Connect to a computer with Full access first.");

    useAppStore.setState({
      environments: { anchor: env("anchor", { isLocal: true }), laptop: env("laptop") },
      primaryHostId: "anchor",
    });
    await setAccess("laptop", "controlled");
    expect(setPeerAccess).toHaveBeenCalledWith("laptop", "controlled", "anchor");
    expect(useHosts.getState().controlled).toContain("laptop");
    await setAccess("laptop", "full");
    expect(useHosts.getState().controlled).not.toContain("laptop");
  });
});

describe("memberJoined notices", () => {
  it("shows once per member and join time, with addedBy and controlled wording and the Review action", () => {
    const info = vi.spyOn(lazyToast, "info").mockImplementation(() => {});
    useAppStore.setState({
      environments: { studio: env("studio", { name: "Studio" }), local: env("local", { isLocal: true }) },
    });
    const member: NetworkMember = {
      kind: "host",
      id: "member-1",
      name: "Laptop",
      access: "controlled",
      removed: false,
      joinedAt: 100,
      addedBy: "Studio",
      revokedAt: null,
      updatedAt: 1,
      origin: "studio",
    };
    expect(handleMemberJoined(member, "studio")).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
    const [title, options] = info.mock.calls[0]!;
    expect(title).toBe("Laptop joined your network");
    expect(options).toMatchObject({
      description: "Added from Studio. Controlled only.",
      action: { label: "Review" },
    });
    options?.action?.onClick();
    expect(mocks.runCommand).toHaveBeenCalledWith("settings.devices");
    expect(handleMemberJoined(member, "another-host")).toBe(false);
  });

  it("announces a later join of a computer this client once failed to introduce", async () => {
    const info = vi.spyOn(lazyToast, "info").mockImplementation(() => {});
    vi.spyOn(api, "pairDevice").mockRejectedValue(new Error("Pairing is off."));
    useAppStore.setState({
      primaryHostId: "studio",
      environments: { studio: env("studio"), laptop: env("laptop", { welcome: welcome("laptop", { address: "https://laptop.tail.ts.net:8734" }) }) },
    });
    await expect(joinNetwork("laptop", "full")).rejects.toThrow("Pairing is off.");
    const member: NetworkMember = {
      kind: "host", id: "laptop", name: "Laptop", access: "full", removed: false, joinedAt: 300,
      addedBy: null, revokedAt: null, updatedAt: 1, origin: "studio",
    };
    expect(handleMemberJoined(member, "studio")).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("skips this client, the local host, the reporting host, and a controlled reporter", () => {
    const info = vi.spyOn(lazyToast, "info").mockImplementation(() => {});
    const self = clientId();
    useHosts.setState({ controlled: ["ctrl"] });
    useAppStore.setState({
      environments: {
        studio: env("studio", { name: "Studio" }),
        local: env("local", { isLocal: true }),
        ctrl: env("ctrl", { access: "controlled" }),
      },
    });
    const base: NetworkMember = {
      kind: "host",
      id: "x",
      name: "X",
      access: "full",
      removed: false,
      joinedAt: 200,
      addedBy: null,
      revokedAt: null,
      updatedAt: 1,
      origin: "studio",
    };
    expect(handleMemberJoined({ ...base, kind: "client", id: self }, "studio")).toBe(false);
    expect(handleMemberJoined({ ...base, id: "local" }, "studio")).toBe(false);
    expect(handleMemberJoined({ ...base, id: "studio" }, "studio")).toBe(false);
    expect(handleMemberJoined({ ...base, id: "new-host" }, "ctrl")).toBe(false);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("attack tests", () => {
  it("X paired first, A later: no silent win, question, answer survives reload, then fullHost() is A and A can remove X", async () => {
    vi.setSystemTime(1_100_000);
    const x = env("x", { openSince: 1_000_000, claims: { a: claim("controlled", 1_000_000) } });
    const a = env("a", { openSince: 1_100_000, claims: { x: claim("controlled", 1_100_000) } });
    useAppStore.setState({ environments: { x, a }, primaryHostId: "a" });
    expect(accessConflicts({ x, a })).toEqual([{ firstId: "a", secondId: "x" }]);
    expect(accessOf("a")).toBe("controlled");
    expect(accessOf("x")).toBe("controlled");
    expect(fullHost()).toBeNull();

    settleAccess("a", "x");
    expect(useHosts.getState().controlled).toEqual(["x"]);
    expect(accessConflicts({ x, a })).toEqual([]);
    expect(accessOf("a")).toBe("full");
    expect(accessOf("x")).toBe("controlled");
    expect(fullHost()).toBe("a");
    expect(JSON.parse(localStorage.getItem("m4code.hosts") ?? "{}").controlled).toEqual(["x"]);

    const unlink = vi.spyOn(api, "unlinkPeer").mockResolvedValue(null);
    await removeFromNetwork("x");
    expect(unlink).toHaveBeenCalledWith("x", "a");
  });

  it("X already believed controlled cannot accuse, vouch or ask", () => {
    useHosts.setState({ controlled: ["x", "y"] });
    const x = env("x", { claims: { a: claim("controlled", 100) } });
    const a = env("a");
    useAppStore.setState({ environments: { x, a }, primaryHostId: "a" });
    expect(accessConflicts({ x, a })).toEqual([]);
    expect(accessOf("a")).toBe("full");
    expect(fullHost()).toBe("a");

    useAppStore.setState({ environments: {} });
    const peers = [
      peer("a", { linked: true, access: "full" }),
      peer("y", { access: "full" }),
    ];
    useAppStore.getState().applyEnvironmentWelcome("x", { ...welcome("x"), peers }, { url: "ws://x:8734/ws" });
    expect(useHosts.getState().vouched.x).toBeUndefined();
    expect(useHosts.getState().controlled).toEqual(["x", "y"]);
    expect(useAppStore.getState().environments.x?.peers).toEqual([]);
  });

  it("reconnecting over and over does not put the question off, and the answer brings the peers back", async () => {
    vi.setSystemTime(2_000_000);
    stopNetwork = startNetwork();
    const store = useAppStore.getState();
    const listed = [peer("x", { linked: true, access: "controlled" }), peer("b", { linked: true, access: "full" })];
    for (const id of ["a", "x"]) store.setEnvironmentStatus(id, "open");
    store.applyEnvironmentWelcome("x", welcome("x"), { url: "ws://x:8734/ws" });
    store.applyEnvironmentWelcome("a", { ...welcome("a"), peers: listed }, { url: "ws://a:8734/ws" });
    const environments = () => useAppStore.getState().environments;
    expect(environments().a?.peers).toEqual([]);
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(25_000);
      store.setEnvironmentStatus("x", "offline");
      // Nobody contradicts A while X is away.
      expect(environments().a?.peers).toHaveLength(2);
      store.setEnvironmentStatus("x", "open");
      expect(environments().a?.peers).toEqual([]);
    }
    expect(accessConflicts(environments())).toEqual([{ firstId: "a", secondId: "x" }]);
    settleAccess("a", "x");
    await Promise.resolve();
    expect(environments().a?.peers.map((one) => one.hostId)).toEqual(["x", "b"]);
    expect(fullHost()).toBe("a");
  });

  it("honest lag of 15 s never asks", () => {
    vi.setSystemTime(2_000_000);
    const s = env("s", { openSince: 2_000_000, claims: { t: claim("controlled", 2_000_000) } });
    const t = env("t", { openSince: 2_000_000, claims: {} });
    useAppStore.setState({ environments: { s, t } });
    expect(accessConflicts({ s, t })).toEqual([]);
    vi.advanceTimersByTime(15_000);
    expect(accessConflicts({ s, t })).toEqual([]);
    useAppStore.getState().applyEnvironmentEvent("t", { type: "peers", access: "controlled", peers: [] });
    vi.advanceTimersByTime(60_000);
    expect(useHosts.getState().controlled).toContain("t");
    expect(accessConflicts({ s, t: useAppStore.getState().environments.t! })).toEqual([]);
  });

  it("a legit lowering confirmed by T itself needs no question", () => {
    vi.setSystemTime(3_000_000);
    const s = env("s", { openSince: 3_000_000, claims: { t: claim("controlled", 3_000_000) } });
    const t = env("t", { openSince: 3_000_000, claims: {} });
    useAppStore.setState({ environments: { s, t } });
    vi.advanceTimersByTime(44_000);
    expect(accessConflicts({ s, t })).toEqual([]);
    useAppStore.getState().applyEnvironmentEvent("t", { type: "peers", access: "controlled", peers: [] });
    vi.advanceTimersByTime(60_000);
    expect(useHosts.getState().controlled).toContain("t");
    expect(accessConflicts({ s, t: useAppStore.getState().environments.t! })).toEqual([]);
    expect(accessOf("t")).toBe("controlled");
  });

  it("the local host's word is final, and nobody else's word controls the local host", () => {
    const localPeers = [peer("y", { access: "full" }), peer("z", { access: "controlled" })];
    useAppStore.getState().applyEnvironmentWelcome(
      "local",
      { ...welcome("local"), peers: localPeers },
      { url: "ws://local:8734/ws", isLocal: true },
    );
    expect(useHosts.getState().controlled).toEqual(["z"]);

    const s = env("s", { claims: { local: claim("controlled", 100) } });
    const local = useAppStore.getState().environments.local!;
    useAppStore.setState({ environments: { s, local } });
    expect(accessConflicts({ s, local })).toEqual([]);
    expect(accessOf("local")).toBe("full");
    expect(useHosts.getState().controlled).not.toContain("local");
  });
});
