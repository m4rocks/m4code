import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PROTOCOL_VERSION } from "@/runtime/rpc";

import { diagnosePairingFailure, isHostDescriptor, isUnpaired, pair } from "./pairing";

const WS_URL = "ws://100.64.0.5:8734/ws";
const TS_NET_WS_URL = "wss://viglen.tail.ts.net:8734/ws";
const LOOPBACK_WS_URL = "ws://127.0.0.1:8734/ws";
const BASE = "http://100.64.0.5:8734";

function respond(status: number, body: unknown = null): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    environmentId: "env-1",
    hostName: "viglen",
    address: null,
    protocolVersion: PROTOCOL_VERSION,
    version: "1.2.3",
    capabilities: [],
    pairingOpen: true,
    machine: null,
    ...overrides,
  };
}

/** An HTTPS page, which a plain `http://` host cannot be reached from. */
function httpsPage(): void {
  vi.stubGlobal("location", { protocol: "https:", href: "https://code.m4.rocks/" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isUnpaired", () => {
  it("is false when the auth probe answers 204", async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(204));
    vi.stubGlobal("fetch", fetchMock);

    expect(await isUnpaired(WS_URL)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/.well-known/m4code/auth`, { method: "GET", headers: {} });
  });

  it("is false when the auth probe answers 200", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(200)));
    expect(await isUnpaired(WS_URL)).toBe(false);
  });

  it("is true when the auth probe answers 401", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(401)));
    expect(await isUnpaired(WS_URL)).toBe(true);
  });

  it("falls back to the attachments probe on a 404 from an older host, unpaired on 401", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(404))
      .mockResolvedValueOnce(respond(401));
    vi.stubGlobal("fetch", fetchMock);

    expect(await isUnpaired(WS_URL)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`${BASE}/attachments/pairing`);
  });

  it("falls back to the attachments probe on a 404 from an older host, paired on 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(404))
      .mockResolvedValueOnce(respond(404));
    vi.stubGlobal("fetch", fetchMock);

    expect(await isUnpaired(WS_URL)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends a token the page was opened with on both probes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(404))
      .mockResolvedValueOnce(respond(401));
    vi.stubGlobal("fetch", fetchMock);

    expect(await isUnpaired(WS_URL, "tok-1")).toBe(true);
    for (const call of fetchMock.mock.calls) {
      expect(call?.[1]).toEqual({ method: "GET", headers: { Authorization: "Bearer tok-1" } });
    }
  });

  it("is false when the host is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    expect(await isUnpaired(WS_URL)).toBe(false);
  });
});

describe("isHostDescriptor", () => {
  it("accepts a descriptor and rejects other JSON", () => {
    expect(isHostDescriptor(descriptor())).toBe(true);
    expect(isHostDescriptor(null)).toBe(false);
    expect(isHostDescriptor("nope")).toBe(false);
    expect(isHostDescriptor({ environmentId: "env-1" })).toBe(false);
    expect(isHostDescriptor(descriptor({ capabilities: "none" }))).toBe(false);
    expect(isHostDescriptor(descriptor({ protocolVersion: "2" }))).toBe(false);
  });
});

describe("diagnosePairingFailure", () => {
  it("reports mixed content on an HTTPS page reaching a plain http:// host, without probing", async () => {
    httpsPage();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("mixed-content");
    expect(diagnostic.message).toContain("HTTPS");
    expect(diagnostic.hint).toContain("Settings → Devices → Remote access");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not report mixed content for a wss:// host on an HTTPS page", async () => {
    httpsPage();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(200, descriptor())));

    const diagnostic = await diagnosePairingFailure(TS_NET_WS_URL);
    expect(diagnostic.kind).toBe("incomplete");
  });

  it("reports an unreachable Tailscale IP with Tailscale advice", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("unreachable");
    expect(diagnostic.message).toBe("Cannot reach the host.");
    expect(diagnostic.hint).toContain("Tailscale is connected on both devices");
  });

  it("reports an unreachable .ts.net name with name and firewall advice", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const diagnostic = await diagnosePairingFailure(TS_NET_WS_URL);
    expect(diagnostic.kind).toBe("unreachable");
    expect(diagnostic.hint).toContain("the name matches the desktop's exactly");
    expect(diagnostic.hint).toContain("firewall");
  });

  it("mentions a timeout when the failure was one", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";

    const diagnostic = await diagnosePairingFailure(WS_URL, timeout);
    expect(diagnostic.kind).toBe("unreachable");
    expect(diagnostic.hint).toContain("timed out");
  });

  it("reports a reachable loopback host that is not running with plain advice", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const diagnostic = await diagnosePairingFailure(LOOPBACK_WS_URL);
    expect(diagnostic.kind).toBe("unreachable");
    expect(diagnostic.hint).toBe("Check that the host is still running, then try again.");
  });

  it("reports a reachable server that is not an m4code host on a non-200", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(404)));

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("not-m4code");
    expect(diagnostic.message).toBe("That address is reachable, but it is not an m4code host (check the port or URL).");
  });

  it("reports a reachable server that is not an m4code host on foreign JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(200, { hello: "world" })));

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("not-m4code");
    expect(diagnostic.message).toBe("That address is reachable, but it is not an m4code host (check the port or URL).");
  });

  it("reports a protocol version mismatch with both versions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(200, descriptor({ protocolVersion: PROTOCOL_VERSION + 1 }))));

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("protocol-mismatch");
    expect(diagnostic.message).toBe("Update m4code on this device or the host.");
    expect(diagnostic.hint).toContain(`protocol ${PROTOCOL_VERSION}`);
    expect(diagnostic.hint).toContain(`${PROTOCOL_VERSION + 1}`);
  });

  it("reports an m4code host on the right protocol whose pair request did not finish", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(200, descriptor())));

    const diagnostic = await diagnosePairingFailure(WS_URL);
    expect(diagnostic.kind).toBe("incomplete");
    expect(diagnostic.message).toBe("The host is reachable, but pairing did not finish. Try again.");
  });
});

describe("pair", () => {
  it("returns the host ready to save on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(respond(200, { token: "abc", hostName: "viglen", environmentId: "env-1" })),
    );

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome).toEqual({
      ok: true,
      host: { id: "env-1", name: "viglen", url: WS_URL, token: "abc" },
    });
  });

  it("diagnoses an unreachable host when the request never lands", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("unreachable");
    expect(outcome.message).toBe("Cannot reach the host.");
    expect(outcome.hint).toContain("Tailscale");
  });

  it("diagnoses mixed content when an HTTPS page cannot reach a plain http:// host", async () => {
    httpsPage();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("mixed-content");
    expect(outcome.hint).toContain("Settings → Devices → Remote access");
    // The browser blocks the request itself; no descriptor probe follows.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("diagnoses a host that answers the descriptor probe but not the pair request", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(respond(200, descriptor()));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("incomplete");
  });

  it("diagnoses a protocol mismatch found by the descriptor probe", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(respond(200, descriptor({ protocolVersion: PROTOCOL_VERSION + 1 })));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("protocol-mismatch");
    expect(outcome.message).toBe("Update m4code on this device or the host.");
  });

  it("diagnoses a reachable address that is not an m4code host", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(respond(200, { hello: "world" }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("not-m4code");
  });

  it("reports a 426 as a protocol mismatch", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(426, {})));

    const outcome = await pair(WS_URL, "123456", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("protocol-mismatch");
    expect(outcome.message).toBe("Update m4code on this device or the host.");
  });

  it("preserves the host's own sentence when the code is refused", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(403, { error: "Wrong code. 4 attempts left." })));

    const outcome = await pair(WS_URL, "000000", "Desk phone");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("refused");
    expect(outcome.message).toBe("Wrong code. 4 attempts left.");
  });

  it("falls back to a status sentence when the host gives none", async () => {
    const cases: [number, string][] = [
      [401, "That code was refused. Open pairing on the host and try again."],
      [404, "This host has no pairing endpoint. Update it, then try again."],
      [429, "Too many pairing attempts. Wait a moment, then try again."],
      [500, "The host could not finish pairing. Try again."],
    ];
    for (const [status, message] of cases) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(status)));
      const outcome = await pair(WS_URL, "123456", "Desk phone");
      expect(outcome.ok).toBe(false);
      if (outcome.ok) continue;
      expect(outcome.kind).toBe("refused");
      expect(outcome.message).toBe(message);
    }
  });
});
