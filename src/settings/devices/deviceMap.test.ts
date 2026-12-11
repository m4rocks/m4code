import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { Device } from "@/protocol/Device";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { EnvironmentState } from "@/runtime/store";

import {
  buildNetworkSnapshot,
  classifyTransport,
  loadDeviceMapCache,
  saveDeviceMapCache,
} from "./deviceMap";

function makeEnv(id: string, name: string, overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id,
    name,
    url: `ws://100.64.0.10:8734/ws`,
    address: `http://100.64.0.10:8734`,
    isLocal: false,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    peers: [],
    settings: {},
    ...overrides,
  };
}

function makeDevice(id: string, name: string, overrides: Partial<Device> = {}): Device {
  return {
    id,
    name,
    scopes: ["read", "write"],
    pairedAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_100_000,
    current: false,
    online: false,
    clientKind: null,
    ...overrides,
  };
}

describe("deviceMap", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("classifies local, Tailscale, LAN, and remote addresses", () => {
    expect(classifyTransport("127.0.0.1:8734")).toBe("local");
    expect(classifyTransport("localhost:8734")).toBe("local");
    expect(classifyTransport("100.64.12.5:8734")).toBe("tailscale");
    expect(classifyTransport("my-mac.tailnet.ts.net")).toBe("tailscale");
    expect(classifyTransport("192.168.1.42:8734")).toBe("lan");
    expect(classifyTransport("10.0.0.5:8734")).toBe("lan");
    expect(classifyTransport("https://host.example.com")).toBe("remote");
    expect(classifyTransport("192.168.1.42:8734", true)).toBe("local");
  });

  it("merges connected hosts, discovered peers, peer links, and web clients from every host", () => {
    const gammaWebClient = makeDevice("web-gamma", "Safari on iPhone", {
      online: true,
      clientKind: "mobile",
    });
    const peerGamma: PeerSummary = {
      hostId: "host-gamma",
      hostName: "Gamma-Workstation",
      address: "http://100.64.0.30:8734",
      linked: false,
      reachable: true,
      lastReachedAt: null,
      lastError: null,
      viaHostId: "host-beta",
      clients: [gammaWebClient],
    };
    const peerBeta: PeerSummary = {
      hostId: "host-beta",
      hostName: "Beta-Laptop",
      address: "http://100.64.0.20:8734",
      linked: true,
      reachable: true,
      lastReachedAt: 1_700_000_050_000,
      lastError: null,
      viaHostId: null,
      clients: [],
    };

    const envAlpha = makeEnv("host-alpha", "Alpha-Desktop", { isLocal: true, address: "http://127.0.0.1:8734" });
    const envBeta = makeEnv("host-beta", "Beta-Laptop", { address: "http://100.64.0.20:8734" });

    const snapshot = buildNetworkSnapshot(
      [
        {
          env: envAlpha,
          devices: [
            // Linking leaves Beta's callback token here, and Beta's window connects here too; both are the link.
            makeDevice("tok-beta", "Peer · Beta-Laptop", { online: false }),
            makeDevice("win-beta", "m4code Desktop (Beta-Laptop)", { online: true, clientKind: "desktop" }),
            makeDevice("web-alpha", "Chrome on Windows", { online: true, clientKind: "browser" }),
          ],
          peers: [peerBeta, peerGamma],
        },
        {
          env: envBeta,
          devices: [
            makeDevice("tok-alpha", "Peer · Alpha-Desktop", { online: false }),
            // This window's own connection to Beta.
            makeDevice("win-alpha", "m4code Desktop (Alpha-Desktop)", { current: true, clientKind: "desktop" }),
            // A desktop app on a machine that is not one of the hosts is a client like any other.
            makeDevice("win-delta", "m4code Desktop (Delta-Mini)", { online: true, clientKind: "desktop" }),
            makeDevice("web-beta", "Firefox on Linux", { online: false, clientKind: "browser" }),
          ],
          peers: [
            {
              ...peerBeta,
              hostId: "host-alpha",
              hostName: "Alpha-Desktop",
              address: "http://100.64.0.10:8734",
            },
            { ...peerGamma, linked: true, viaHostId: null },
          ],
        },
      ],
      null,
      1_700_000_200_000,
    );

    expect(snapshot.hosts.map((h) => h.id)).toEqual(["host-alpha", "host-beta", "host-gamma"]);
    expect(snapshot.hosts.find((h) => h.id === "host-gamma")?.discovered).toBe(true);

    // Web/mobile clients from Alpha, Beta, AND discovered Gamma should all appear; peer host tokens should not.
    expect(snapshot.clients.map((c) => `${c.hostId}:${c.name}:${c.online}:${c.canRevoke}`)).toEqual([
      "host-alpha:Chrome on Windows:true:true",
      "host-beta:m4code Desktop (Delta-Mini):true:true",
      "host-gamma:Safari on iPhone:true:false",
      "host-beta:Firefox on Linux:false:true",
    ]);

    // Peer-to-peer links are deduplicated.
    expect(snapshot.peerLinks.map((l) => l.id).sort()).toEqual([
      "host-alpha--host-beta",
      "host-alpha--host-gamma",
      "host-beta--host-gamma",
    ]);
  });

  it("persists and loads cached snapshots and retains clients when a host is temporarily offline", () => {
    const envAlpha = makeEnv("host-alpha", "Alpha-Desktop", { isLocal: true });
    const initial = buildNetworkSnapshot(
      [
        {
          env: envAlpha,
          devices: [makeDevice("web-1", "Chrome on Mac", { online: true, clientKind: "browser" })],
          peers: [],
        },
      ],
      null,
      Date.now(),
    );

    saveDeviceMapCache(initial);
    const loaded = loadDeviceMapCache();
    expect(loaded).not.toBeNull();
    expect(loaded?.clients).toHaveLength(1);

    const offlineSnapshot = buildNetworkSnapshot(
      [{ env: { ...envAlpha, status: "reconnecting" }, devices: null, peers: [] }],
      loaded,
      Date.now(),
    );
    expect(offlineSnapshot.clients).toHaveLength(1);
    expect(offlineSnapshot.clients[0]?.name).toBe("Chrome on Mac");
    expect(offlineSnapshot.clients[0]?.online).toBe(false);
  });
});
