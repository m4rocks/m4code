import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { adoptPushSubscription, disablePush, enablePush, registerPush, type StoredPush } from "./push";
import { useAppStore, type EnvironmentState } from "./store";

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
}));

vi.mock("./api", () => ({ call: mocks.call }));

const STORAGE_KEY = "m4code.push";

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function storedRow(overrides: Partial<StoredPush> = {}): StoredPush {
  return {
    endpoint: "https://push.example/old",
    p256dh: "old-p256dh",
    auth: "old-auth",
    vapidPrivate: "old-private",
    vapidPublic: "old-public",
    ...overrides,
  };
}

function writeRow(row: StoredPush): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(row));
}

function readRow(): StoredPush | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw === null ? null : (JSON.parse(raw) as StoredPush);
}

function fakeSubscription(
  endpoint: string,
  keys: { p256dh: string; auth: string } = { p256dh: `p256dh-${endpoint}`, auth: `auth-${endpoint}` },
): PushSubscription {
  return {
    endpoint,
    unsubscribe: vi.fn().mockResolvedValue(true),
    toJSON: () => ({ endpoint, keys }),
  } as unknown as PushSubscription;
}

interface FakeRegistration {
  pushManager: {
    getSubscription: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
  };
}

function fakeRegistration(subscription: PushSubscription | null): FakeRegistration {
  return {
    pushManager: {
      getSubscription: vi.fn().mockResolvedValue(subscription),
      subscribe: vi.fn(),
    },
  };
}

function installServiceWorker(registration: FakeRegistration): void {
  Object.defineProperty(navigator, "serviceWorker", {
    value: { ready: Promise.resolve(registration), getRegistration: () => Promise.resolve(registration) },
    configurable: true,
    writable: true,
  });
}

function env(overrides: Partial<EnvironmentState> & Pick<EnvironmentState, "id" | "name">): EnvironmentState {
  return {
    url: "ws://127.0.0.1:8734",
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
    update: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn().mockResolvedValue("granted") });
  vi.stubGlobal("PushManager", class PushManager {});
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.call.mockReset();
  useAppStore.setState({ environments: {} });
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe("enablePush", () => {
  it("restores the old subscription when rotation fails and leaves localStorage untouched", async () => {
    const oldPublicRaw = new Uint8Array(65).map((_, index) => index + 1);
    const stored = storedRow({ vapidPublic: base64url(oldPublicRaw) });
    writeRow(stored);
    // The browser holds a different endpoint than the stored row, so enablePush rotates.
    const current = fakeSubscription("https://push.example/elsewhere");
    const registration = fakeRegistration(current);
    registration.pushManager.subscribe
      .mockRejectedValueOnce(new Error("subscribe failed"))
      .mockResolvedValueOnce(fakeSubscription("https://push.example/restored"));
    installServiceWorker(registration);

    await expect(enablePush()).rejects.toThrow("subscribe failed");

    // The old browser subscription was dropped for the rotation, and the old VAPID key was tried again.
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(2);
    const rollbackKey = registration.pushManager.subscribe.mock.calls[1][0].applicationServerKey as Uint8Array;
    expect(Array.from(rollbackKey)).toEqual(Array.from(oldPublicRaw));
    // localStorage still describes the old subscription, byte for byte.
    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(stored));
    expect(mocks.call).not.toHaveBeenCalled();
  });

  it("keeps localStorage truthful and names the failed hosts when host registration partly fails", async () => {
    const registration = fakeRegistration(null);
    registration.pushManager.subscribe.mockResolvedValue(
      fakeSubscription("https://push.example/new", { p256dh: "new-p256dh", auth: "new-auth" }),
    );
    installServiceWorker(registration);
    useAppStore.setState({
      environments: {
        "env-alpha": env({ id: "env-alpha", name: "Alpha" }),
        "env-beta": env({ id: "env-beta", name: "Beta" }),
      },
    });
    mocks.call.mockImplementation((_method: string, _params: unknown, hostId?: string) =>
      hostId === "env-beta" ? Promise.reject(new Error("unreachable")) : Promise.resolve(null),
    );

    const error: unknown = await enablePush().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Beta/);
    expect((error as Error).message).not.toMatch(/Alpha/);

    // The browser is subscribed, so localStorage says so; the failed host self-heals on next connect.
    expect(readRow()?.endpoint).toBe("https://push.example/new");
    expect(mocks.call).toHaveBeenCalledWith("push.subscribe", expect.objectContaining({ endpoint: "https://push.example/new" }), "env-alpha");
    expect(mocks.call).toHaveBeenCalledWith("push.subscribe", expect.objectContaining({ endpoint: "https://push.example/new" }), "env-beta");
  });

  it("still succeeds when the IndexedDB mirror is unavailable", async () => {
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new Error("storage denied");
      },
    });
    const registration = fakeRegistration(null);
    registration.pushManager.subscribe.mockResolvedValue(fakeSubscription("https://push.example/new"));
    installServiceWorker(registration);
    useAppStore.setState({ environments: { "env-alpha": env({ id: "env-alpha", name: "Alpha" }) } });
    mocks.call.mockResolvedValue(null);

    await enablePush();

    expect(readRow()?.endpoint).toBe("https://push.example/new");
  });
});

describe("disablePush", () => {
  it("unsubscribes the browser and the hosts before clearing localStorage", async () => {
    const stored = storedRow();
    writeRow(stored);
    const order: string[] = [];
    const current = fakeSubscription(stored.endpoint);
    current.unsubscribe = vi.fn().mockImplementation(async () => {
      order.push("browser");
      return true;
    });
    const registration = fakeRegistration(current);
    installServiceWorker(registration);
    useAppStore.setState({ environments: { "env-alpha": env({ id: "env-alpha", name: "Alpha" }) } });
    let storedAtHostCall: string | null = null;
    mocks.call.mockImplementation(async () => {
      order.push("host");
      storedAtHostCall = localStorage.getItem(STORAGE_KEY);
      return null;
    });

    await disablePush();

    expect(order).toEqual(["browser", "host"]);
    expect(mocks.call).toHaveBeenCalledWith("push.unsubscribe", { endpoint: stored.endpoint }, "env-alpha");
    // localStorage still described the live subscription while the hosts were told, and is cleared only after.
    expect(storedAtHostCall).toBe(JSON.stringify(stored));
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

describe("registerPush", () => {
  it("adopts a rotated browser endpoint instead of disabling push", async () => {
    const stored = storedRow();
    writeRow(stored);
    const rotated = fakeSubscription("https://push.example/rotated", { p256dh: "rot-p256dh", auth: "rot-auth" });
    const registration = fakeRegistration(rotated);
    installServiceWorker(registration);
    mocks.call.mockResolvedValue(null);

    await registerPush("env-alpha");

    // The stored row now describes the rotated subscription, keeping the existing VAPID keys.
    expect(readRow()).toEqual({
      ...stored,
      endpoint: "https://push.example/rotated",
      p256dh: "rot-p256dh",
      auth: "rot-auth",
    });
    expect(mocks.call).toHaveBeenCalledWith(
      "push.subscribe",
      expect.objectContaining({
        endpoint: "https://push.example/rotated",
        p256dh: "rot-p256dh",
        auth: "rot-auth",
        vapidPrivate: "old-private",
        vapidPublic: "old-public",
      }),
      "env-alpha",
    );
  });

  it("clears localStorage only when the browser has no subscription at all", async () => {
    writeRow(storedRow());
    const registration = fakeRegistration(null);
    installServiceWorker(registration);

    await registerPush("env-alpha");

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(mocks.call).not.toHaveBeenCalled();
  });
});

describe("adoptPushSubscription", () => {
  it("returns null and writes nothing when there is no stored VAPID key to adopt into", async () => {
    const rotated = fakeSubscription("https://push.example/rotated");

    await expect(adoptPushSubscription(rotated)).resolves.toBeNull();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("notifies currently open remote hosts when requested", async () => {
    const stored = storedRow();
    writeRow(stored);
    useAppStore.setState({
      environments: {
        "env-alpha": env({ id: "env-alpha", name: "Alpha" }),
        "env-local": env({ id: "env-local", name: "Local", isLocal: true }),
      },
    });
    mocks.call.mockResolvedValue(null);
    const rotated = fakeSubscription("https://push.example/rotated", { p256dh: "rot-p256dh", auth: "rot-auth" });

    const adopted = await adoptPushSubscription(rotated, { notifyHosts: true });

    expect(adopted?.endpoint).toBe("https://push.example/rotated");
    expect(mocks.call).toHaveBeenCalledTimes(1);
    expect(mocks.call).toHaveBeenCalledWith(
      "push.subscribe",
      expect.objectContaining({ endpoint: "https://push.example/rotated", vapidPublic: "old-public" }),
      "env-alpha",
    );
  });
});
