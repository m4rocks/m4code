import { describe, expect, it } from "vite-plus/test";

import type { Device } from "@/protocol/Device";
import type { EnvironmentState } from "@/runtime/store";

import { buildNetworkSnapshot } from "./deviceMap";

function env(id: string, name: string): EnvironmentState {
  return {
    id,
    name,
    url: `ws://127.0.0.1:1/${id}`,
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
  };
}

function device(id: string, name: string, clientId: string | null, online = false): Device {
  return { id, name, scopes: [], pairedAt: 1, lastSeenAt: null, current: false, online, clientKind: "mobile", clientId };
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

  it("leaves out a desktop's link to another desktop on the map, whatever kind it reported", () => {
    const snapshot = buildNetworkSnapshot([
      { env: env("a", "Alpha"), devices: [{ ...device("a-1", "Peer · Bravo", null), clientKind: null }], peers: [] },
      { env: env("b", "Bravo"), devices: [], peers: [] },
    ]);
    expect(snapshot.clients).toEqual([]);
  });
});
