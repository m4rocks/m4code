import { describe, expect, it } from "vite-plus/test";

import type { Device } from "@/protocol/Device";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { EnvironmentState } from "@/runtime/store";

import { buildNetworkSnapshot, type NetworkScanSnapshot } from "./deviceMap";

function env(id: string, name: string, status: EnvironmentState["status"] = "open"): EnvironmentState {
  return {
    id,
    name,
    url: `ws://127.0.0.1:1/${id}`,
    address: null,
    isLocal: false,
    status,
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    lastError: null,
  };
}

function device(id: string, name: string, clientId: string | null, online = false, peerLink = false): Device {
  return { id, name, scopes: [], pairedAt: 1, lastSeenAt: null, current: false, online, clientKind: "mobile", clientId, peerLink };
}

describe("buildNetworkSnapshot", () => {
  it("draws a client paired with several desktops once, with a pairing on each", () => {
    const snapshot = buildNetworkSnapshot([
      { env: env("a", "Alpha"), devices: [device("a-1", "Safari on iPhone", "phone"), device("a-2", "Safari on iPhone", null)], peers: [] },
      { env: env("b", "Bravo"), devices: [device("b-1", "Safari on iPhone", "phone", true), device("b-2", "Safari on iPhone", null)], peers: [] },
    ]);

    const phone = snapshot.clients.find((client) => client.key === "phone");
    expect(phone?.pairings.map((p) => [p.hostId, p.deviceId])).toEqual([
      ["a", "a-1"],
      ["b", "b-1"],
    ]);
    expect(phone?.online).toBe(true);
    // Without an id of its own, a device cannot be told from another phone of the same make.
    expect(snapshot.clients.map((client) => client.key).sort()).toEqual(["a:a-2", "b:b-2", "phone"]);
  });

  it("leaves out a desktop's link to another desktop on the map, but not a spoofed name", () => {
    const snapshot = buildNetworkSnapshot([
      {
        env: env("a", "Alpha"),
        devices: [
          { ...device("a-1", "Peer · Bravo", null, false, true), clientKind: null },
          { ...device("a-2", "Peer · Bravo", null, false, false), clientKind: "browser" },
        ],
        peers: [],
      },
      { env: env("b", "Bravo"), devices: [], peers: [] },
    ]);
    expect(snapshot.clients.map((c) => c.key)).toEqual(["a:a-2"]);
  });

  it("lets live and peer-reported listings win over stale cache and marks cached pairings non-revocable", () => {
    const cache: NetworkScanSnapshot = {
      scannedAt: 1000,
      hosts: [],
      peerLinks: [],
      clients: [
        {
          key: "phone",
          hostId: "a",
          hostName: "Alpha",
          name: "Safari on iPhone",
          kind: "mobile",
          online: true,
          current: false,
          pairedAt: 1,
          lastSeenAt: null,
          pairings: [
            { hostId: "a", hostName: "Alpha", deviceId: "a-1", canRevoke: true },
            { hostId: "b", hostName: "Bravo", deviceId: "b-1", canRevoke: true },
          ],
        },
      ],
    };

    // Offline host A is first, live host B is second: live listing on B stays online and revocable, A's cached pairing is non-revocable.
    const liveOverCache = buildNetworkSnapshot(
      [
        { env: env("a", "Alpha", "reconnecting"), devices: null, peers: [] },
        { env: env("b", "Bravo", "open"), devices: [device("b-1", "Safari on iPhone", "phone", true)], peers: [] },
      ],
      cache,
      5000,
    );
    expect(liveOverCache.clients).toHaveLength(1);
    expect(liveOverCache.clients[0]?.online).toBe(true);
    expect(liveOverCache.clients[0]?.pairings).toEqual([
      { hostId: "b", hostName: "Bravo", deviceId: "b-1", canRevoke: true },
      { hostId: "a", hostName: "Alpha", deviceId: "a-1", canRevoke: false },
    ]);

    // A reachable peer reporting empty clients overrides stale cache so revoked clients disappear.
    const peerEmpty: PeerSummary = {
      hostId: "a",
      hostName: "Alpha",
      address: "",
      linked: true,
      reachable: true,
      lastReachedAt: null,
      lastError: null,
      viaHostId: null,
      machine: null,
      threads: [],
      clients: [],
    };
    const peerOverCache = buildNetworkSnapshot(
      [
        { env: env("a", "Alpha", "reconnecting"), devices: null, peers: [] },
        { env: env("b", "Bravo", "open"), devices: [], peers: [peerEmpty] },
      ],
      cache,
      5000,
    );
    expect(peerOverCache.clients).toEqual([]);

    // When every host is offline, scannedAt is preserved rather than refreshed forever.
    const allOffline = buildNetworkSnapshot(
      [{ env: env("a", "Alpha", "offline"), devices: null, peers: [] }],
      cache,
      9000,
      "phone",
    );
    expect(allOffline.clients[0]?.current).toBe(true);
    expect(allOffline.clients[0]?.online).toBe(false);
    expect(allOffline.scannedAt).toBe(1000);
    expect(allOffline.clients[0]?.pairings).toEqual([{ hostId: "a", hostName: "Alpha", deviceId: "a-1", canRevoke: false }]);
  });

  it("marks a controlled computer from its own report or from a linked peer", () => {
    const peerControlled: PeerSummary = {
      hostId: "c",
      hostName: "Charlie",
      address: "",
      linked: false,
      reachable: false,
      lastReachedAt: null,
      lastError: null,
      viaHostId: null,
      machine: null,
      threads: [],
      clients: [],
      access: "controlled",
    };
    const snapshot = buildNetworkSnapshot([
      { env: { ...env("a", "Alpha"), access: "controlled" }, devices: [], peers: [] },
      { env: env("b", "Bravo"), devices: [], peers: [peerControlled] },
    ]);
    expect(snapshot.hosts.find((host) => host.id === "a")?.access).toBe("controlled");
    expect(snapshot.hosts.find((host) => host.id === "b")?.access).toBe("full");
    expect(snapshot.hosts.find((host) => host.id === "c")?.access).toBe("controlled");
  });

  it("drops a client revoked everywhere even when another host with its stale pairing is offline", () => {
    const cache: NetworkScanSnapshot = {
      scannedAt: 1000,
      hosts: [],
      peerLinks: [],
      clients: [
        {
          key: "phone",
          hostId: "a",
          hostName: "Alpha",
          name: "Safari on iPhone",
          kind: "mobile",
          online: true,
          current: false,
          pairedAt: 1,
          lastSeenAt: null,
          pairings: [
            { hostId: "a", hostName: "Alpha", deviceId: "a-1", canRevoke: true },
            { hostId: "b", hostName: "Bravo", deviceId: "b-1", canRevoke: true },
          ],
        },
      ],
    };
    const snapshot = buildNetworkSnapshot(
      [
        { env: env("a", "Alpha", "reconnecting"), devices: null, peers: [] },
        { env: env("b", "Bravo", "open"), devices: [], peers: [] },
      ],
      cache,
      5000,
    );
    expect(snapshot.clients).toEqual([]);
  });

  it("carries why a host is unreachable, from its own environment or a linked peer's report", () => {
    const peer = (hostId: string, lastError: string | null): PeerSummary => ({
      hostId,
      hostName: hostId,
      address: "",
      linked: true,
      reachable: false,
      lastReachedAt: null,
      lastError,
      viaHostId: null,
      machine: null,
      clients: [],
      threads: [],
    });
    const snapshot = buildNetworkSnapshot([
      { env: { ...env("a", "Alpha", "offline"), lastError: "Cannot reach this computer." }, devices: null, peers: [] },
      {
        env: env("b", "Bravo"),
        devices: null,
        peers: [peer("c", "Tailscale is off"), peer("a", "a peer's stale claim"), peer("d", "the lid is closed")],
      },
      { env: env("d", "Delta", "offline"), devices: null, peers: [] },
    ]);
    // The host's own error wins over what a peer claims about it.
    expect(snapshot.hosts.find((host) => host.id === "a")?.lastError).toBe("Cannot reach this computer.");
    // A discovered peer explains itself.
    expect(snapshot.hosts.find((host) => host.id === "c")?.lastError).toBe("Tailscale is off");
    // A connected host that is down says nothing itself; the linked peer's report fills the gap.
    expect(snapshot.hosts.find((host) => host.id === "d")?.lastError).toBe("the lid is closed");
    expect(snapshot.hosts.find((host) => host.id === "b")?.lastError).toBeNull();
  });
});
