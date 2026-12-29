import { afterEach, describe, expect, it } from "vite-plus/test";

import { displayHostName, machineLabel, normalizeHostUrl, readHostedPairingParams, tailnetOf, useHosts } from "./hosts";

afterEach(() => {
  localStorage.clear();
  useHosts.setState({ hosts: [], dismissedPeerIds: [], revokedPeerIds: [], renewableIds: [] });
});

describe("hosts", () => {
  it("normalizes Tailscale MagicDNS hostnames, Tailnet IPs, and loopback only", () => {
    expect(normalizeHostUrl("100.64.0.5:8734")).toEqual({
      httpBaseUrl: "http://100.64.0.5:8734",
      wsUrl: "ws://100.64.0.5:8734/ws",
      displayHost: "100.64.0.5:8734",
    });
    expect(normalizeHostUrl("100.64.0.5")).toEqual({
      httpBaseUrl: "http://100.64.0.5:8734",
      wsUrl: "ws://100.64.0.5:8734/ws",
      displayHost: "100.64.0.5:8734",
    });
    expect(normalizeHostUrl("fd7a:115c:a1e0::1")).toEqual({
      httpBaseUrl: "http://[fd7a:115c:a1e0::1]:8734",
      wsUrl: "ws://[fd7a:115c:a1e0::1]:8734/ws",
      displayHost: "[fd7a:115c:a1e0::1]:8734",
    });
    expect(normalizeHostUrl("127.0.0.1:8734")).toEqual({
      httpBaseUrl: "http://127.0.0.1:8734",
      wsUrl: "ws://127.0.0.1:8734/ws",
      displayHost: "127.0.0.1:8734",
    });
    expect(normalizeHostUrl("my-mac.tailnet.ts.net")).toEqual({
      httpBaseUrl: "https://my-mac.tailnet.ts.net:8734",
      wsUrl: "wss://my-mac.tailnet.ts.net:8734/ws",
      displayHost: "my-mac.tailnet.ts.net:8734",
    });
    expect(normalizeHostUrl("https://my-mac.tailnet.ts.net/")?.displayHost).toBe("my-mac.tailnet.ts.net:8734");
    expect(normalizeHostUrl("my-mac.tailnet.ts.net:8734")).toEqual({
      httpBaseUrl: "https://my-mac.tailnet.ts.net:8734",
      wsUrl: "wss://my-mac.tailnet.ts.net:8734/ws",
      displayHost: "my-mac.tailnet.ts.net:8734",
    });
    expect(normalizeHostUrl("wss://mac.ts.net:8443/ws")).toEqual({
      httpBaseUrl: "https://mac.ts.net:8443",
      wsUrl: "wss://mac.ts.net:8443/ws",
      displayHost: "mac.ts.net:8443",
    });
    // Non-Tailscale LAN and public domains are rejected.
    expect(normalizeHostUrl("192.168.1.42:8734")).toBeNull();
    expect(normalizeHostUrl("https://example.com")).toBeNull();
    expect(normalizeHostUrl("ftp://invalid")).toBeNull();
    expect(normalizeHostUrl("   ")).toBeNull();
  });

  it("expands a bare machine name on the tailnet it is given", () => {
    expect(normalizeHostUrl("buzzard", "vulture-anoles.ts.net")?.httpBaseUrl).toBe(
      "https://buzzard.vulture-anoles.ts.net:8734",
    );
    expect(normalizeHostUrl(" Buzzard:8735 ", "vulture-anoles.ts.net")?.wsUrl).toBe(
      "wss://buzzard.vulture-anoles.ts.net:8735/ws",
    );
    // Without a tailnet a bare name is not an address, and names that are already one are left alone.
    expect(normalizeHostUrl("buzzard")).toBeNull();
    expect(normalizeHostUrl("localhost:1420", "vulture-anoles.ts.net")?.httpBaseUrl).toBe("http://localhost:1420");
    expect(normalizeHostUrl("100.64.0.5:8734", "vulture-anoles.ts.net")?.httpBaseUrl).toBe("http://100.64.0.5:8734");
  });

  it("names a MagicDNS desktop by its machine name, keeping only a port that is not the default", () => {
    expect(machineLabel("viglen.vulture-anoles.ts.net:8734")).toBe("viglen");
    expect(machineLabel("wss://viglen.vulture-anoles.ts.net:8734/ws")).toBe("viglen");
    expect(machineLabel("https://viglen.vulture-anoles.ts.net:8735")).toBe("viglen:8735");
    expect(machineLabel("ws://100.64.0.5:8734/ws")).toBe("100.64.0.5:8734");
  });

  it("reads the tailnet from a host address", () => {
    expect(tailnetOf("https://viglen.vulture-anoles.ts.net:8734")).toBe("vulture-anoles.ts.net");
    expect(tailnetOf("wss://viglen.vulture-anoles.ts.net:8734/ws")).toBe("vulture-anoles.ts.net");
    expect(tailnetOf("viglen.vulture-anoles.ts.net:8734")).toBe("vulture-anoles.ts.net");
    expect(tailnetOf("http://100.64.0.5:8734")).toBeNull();
    expect(tailnetOf(null)).toBeNull();
  });

  it("reads hosted pairing query parameters", () => {
    expect(readHostedPairingParams("https://app.m4code.dev/?host=100.64.0.5:8734&code=123-456")).toEqual({
      host: "100.64.0.5:8734",
      code: "123456",
    });
    expect(readHostedPairingParams("https://app.m4code.dev/")).toBeNull();
  });

  it("adds, deduplicates, removes, and tracks dismissed peer hosts", () => {
    useHosts.getState().addHost({ id: "mac", name: "MacBook", url: "wss://mac.ts.net/ws", token: "tok-1" });
    useHosts.getState().addHost({ id: "pc", name: "Desktop", url: "ws://100.64.0.2:8734/ws", token: "tok-2" });
    expect(useHosts.getState().hosts.map((h) => h.id)).toEqual(["mac", "pc"]);
    expect(useHosts.getState().hosts.some((host) => host.id === "pc")).toBe(true);

    useHosts.getState().removeHost("pc", true);
    expect(useHosts.getState().hosts.some((host) => host.id === "pc")).toBe(false);
    expect(useHosts.getState().dismissedPeerIds).toContain("pc");

    useHosts.getState().undismissPeer("pc");
    expect(useHosts.getState().dismissedPeerIds).not.toContain("pc");
  });

  it("pairing by hand brings back computers that signed this client out, never one the user disconnected", () => {
    useHosts.getState().removeHost("left", true);
    useHosts.getState().removeHost("b", "revoked");
    useHosts.getState().removeHost("c", "revoked");
    // The user disconnects it after all.
    useHosts.getState().removeHost("c", true);
    expect(useHosts.getState().dismissedPeerIds).toEqual(["left", "b", "c"]);
    useHosts.getState().addHost({ id: "a", name: "A", url: "ws://100.64.0.3:8734/ws", token: "t" });
    expect(useHosts.getState().dismissedPeerIds).toContain("b");
    useHosts.getState().addHost({ id: "off", name: "Off", url: "ws://100.64.0.4:8734/ws", token: "old" });
    useHosts.getState().pairedByHand("a");
    expect(useHosts.getState().dismissedPeerIds).toEqual(["left", "c"]);
    // One that was off all along refuses the token from before: that is no reason to stay away from it, once.
    useHosts.getState().removeHost("off", "revoked");
    expect(useHosts.getState().dismissedPeerIds).toEqual(["left", "c"]);
    useHosts.getState().removeHost("a", "revoked");
    expect(useHosts.getState().dismissedPeerIds).toEqual(["left", "c", "a"]);
  });

  it("renames a saved host with an alias, and clears it back to the host's own name", () => {
    useHosts.getState().addHost({ id: "mac", name: "MacBook", url: "wss://mac.ts.net/ws", token: "tok-1" });
    expect(displayHostName(useHosts.getState().hosts[0]!)).toBe("MacBook");

    useHosts.getState().renameHost("mac", "  Work laptop  ");
    expect(useHosts.getState().hosts[0]!.alias).toBe("Work laptop");
    expect(displayHostName(useHosts.getState().hosts[0]!)).toBe("Work laptop");

    // Empty and null both clear the alias.
    useHosts.getState().renameHost("mac", "   ");
    expect(useHosts.getState().hosts[0]!.alias).toBeUndefined();
    useHosts.getState().renameHost("mac", "Work laptop");
    useHosts.getState().renameHost("mac", null);
    expect(useHosts.getState().hosts[0]!.alias).toBeUndefined();
    expect(displayHostName(useHosts.getState().hosts[0]!)).toBe("MacBook");

    // Renaming a host that is not saved is a no-op.
    useHosts.getState().renameHost("gone", "Nope");
    expect(useHosts.getState().hosts).toHaveLength(1);
  });

  it("caps a saved alias at 60 characters, like the device names pairing accepts", () => {
    useHosts.getState().addHost({ id: "mac", name: "MacBook", url: "wss://mac.ts.net/ws", token: "tok-1" });

    useHosts.getState().renameHost("mac", `  ${"x".repeat(100)}  `);

    expect(useHosts.getState().hosts[0]!.alias).toBe("x".repeat(60));
    expect(useHosts.getState().hosts[0]!.alias).toHaveLength(60);
  });

  it("keeps a saved alias when a welcome refreshes the host's row", () => {
    useHosts.getState().addHost({ id: "mac", name: "MacBook", url: "wss://mac.ts.net/ws", token: "tok-1" });
    useHosts.getState().renameHost("mac", "Work laptop");
    // The runtime re-saves the host after its welcome, without knowing the alias.
    useHosts.getState().addHost({ id: "mac", name: "macbook-pro", url: "wss://mac.ts.net/ws", token: "tok-1" });
    expect(useHosts.getState().hosts[0]).toMatchObject({ id: "mac", name: "macbook-pro", alias: "Work laptop" });
    expect(displayHostName(useHosts.getState().hosts[0]!)).toBe("Work laptop");
  });

  it("moves a saved host to a new Tailscale address and refuses one outside Tailscale", () => {
    useHosts.getState().addHost({ id: "mac", name: "MacBook", url: "ws://100.64.0.5:8734/ws", token: "tok-1" });
    const moved = useHosts.getState().updateHostUrl("mac", "my-mac.tailnet.ts.net");
    expect(moved.wsUrl).toBe("wss://my-mac.tailnet.ts.net:8734/ws");
    expect(useHosts.getState().hosts[0]).toMatchObject({ id: "mac", url: "wss://my-mac.tailnet.ts.net:8734/ws", token: "tok-1" });

    // The Tailscale-only restriction is intact: LAN and public addresses are refused, and the saved row is untouched.
    expect(() => useHosts.getState().updateHostUrl("mac", "192.168.1.42:8734")).toThrow(/not a Tailscale address/);
    expect(() => useHosts.getState().updateHostUrl("mac", "https://example.com")).toThrow(/not a Tailscale address/);
    expect(() => useHosts.getState().updateHostUrl("gone", "my-mac.tailnet.ts.net")).toThrow(/not saved/);
    expect(useHosts.getState().hosts[0]!.url).toBe("wss://my-mac.tailnet.ts.net:8734/ws");
  });
});
