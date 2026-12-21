import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { api, registerConnection, setConnection } from "./api";
import type { Connection } from "./rpc";
import { useAppStore } from "./store";

function fakeConnection() {
  const request = vi.fn().mockResolvedValue(null);
  return { connection: { request } as unknown as Connection, request };
}

afterEach(() => {
  setConnection(null);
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
