import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { api, connectedHostIds, registerConnection, unregisterConnection } from "./api";
import { ProtocolMismatchError, type Connection } from "./rpc";
import { useAppStore } from "./store";

function fakeConnection() {
  const request = vi.fn().mockResolvedValue(null);
  return { connection: { request } as unknown as Connection, request };
}

afterEach(() => {
  for (const id of connectedHostIds()) unregisterConnection(id);
  useAppStore.setState({ threadHosts: {}, primaryHostId: null, activeSessionHostId: null });
});

describe("session-level host routing", () => {
  it("sends a thread's interrupt to the host that owns the session, not the default connection", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ threadHosts: { t1: "remote" }, primaryHostId: "local" });

    await api.interruptThread("t1");

    expect(remote.request).toHaveBeenCalledWith("threads.interrupt", { id: "t1" });
    expect(local.request).not.toHaveBeenCalled();
  });

  it("falls back to the active session's host for a thread with no recorded owner", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    useAppStore.setState({ primaryHostId: "local" });

    await api.interruptThread("t1");

    expect(local.request).toHaveBeenCalledWith("threads.interrupt", { id: "t1" });
  });
});

describe("protocol negotiation", () => {
  it("sends the current version and rejects a host on another version", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    local.request.mockResolvedValue({ host: { protocolVersion: 1 } });
    const identity = { clientKind: "browser", clientId: "client", deviceName: "Browser" } as const;

    const attempt = api.hello(identity);
    await expect(attempt).rejects.toBeInstanceOf(ProtocolMismatchError);
    await expect(attempt).rejects.toThrow("Update m4code");
    expect(local.request).toHaveBeenCalledWith("host.hello", { ...identity, appends: true, lazyImages: true, protocolVersion: 2 });

    const welcome = { host: { protocolVersion: 2 } };
    local.request.mockResolvedValue(welcome);
    await expect(api.hello(identity)).resolves.toBe(welcome);
  });
});
