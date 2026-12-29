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
  vi.useRealTimers();
  mocks.call.mockReset();
  useAppStore.setState({ environments: {} });
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe("enablePush", () => {
  it("adopts the restored subscription when rotation fails, so every record tracks the live endpoint", async () => {
    const oldPublicRaw = new Uint8Array(65).map((_, index) => index + 1);
    const stored = storedRow({ vapidPublic: base64url(oldPublicRaw) });
    writeRow(stored);
    // The browser holds a different endpoint than the stored row, so enablePush rotates.
    const current = fakeSubscription("https://push.example/elsewhere");
    const registration = fakeRegistration(current);
    const restored = fakeSubscription("https://push.example/restored", { p256dh: "restored-p256dh", auth: "restored-auth" });
    registration.pushManager.subscribe
      .mockRejectedValueOnce(new Error("subscribe failed"))
      .mockResolvedValueOnce(restored);
    installServiceWorker(registration);
    useAppStore.setState({ environments: { "env-alpha": env({ id: "env-alpha", name: "Alpha" }) } });
    mocks.call.mockResolvedValue(null);

    await expect(enablePush()).rejects.toThrow("subscribe failed");

    // The old browser subscription was dropped for the rotation, and the old VAPID key was tried again.
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(2);
    const rollbackKey = registration.pushManager.subscribe.mock.calls[1][0].applicationServerKey as Uint8Array;
    expect(Array.from(rollbackKey)).toEqual(Array.from(oldPublicRaw));
    // The rolled-back subscription is the live one now: localStorage and the open hosts describe it, not the dead
    // endpoint the failed rotation left behind.
    expect(readRow()).toEqual({
      ...stored,
      endpoint: "https://push.example/restored",
      p256dh: "restored-p256dh",
      auth: "restored-auth",
    });
    expect(mocks.call).toHaveBeenCalledWith(
      "push.subscribe",
      expect.objectContaining({ endpoint: "https://push.example/restored", vapidPublic: stored.vapidPublic }),
      "env-alpha",
    );
  });

  it("leaves localStorage on the old row when the rollback itself fails", async () => {
    const stored = storedRow();
    writeRow(stored);
    const current = fakeSubscription("https://push.example/elsewhere");
    const registration = fakeRegistration(current);
    registration.pushManager.subscribe
      .mockRejectedValueOnce(new Error("subscribe failed"))
      .mockRejectedValueOnce(new Error("rollback failed"));
    installServiceWorker(registration);

    await expect(enablePush()).rejects.toThrow("subscribe failed");

    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(stored));
    expect(mocks.call).not.toHaveBeenCalled();
  });

  it("shares one rotation between concurrent calls, so a double tap cannot rotate the keys twice", async () => {
    const registration = fakeRegistration(null);
    let release!: (subscription: PushSubscription) => void;
    const gate = new Promise<PushSubscription>((done) => {
      release = done;
    });
    registration.pushManager.subscribe.mockReturnValue(gate);
    installServiceWorker(registration);

    const first = enablePush();
    const second = enablePush();
    release(fakeSubscription("https://push.example/new"));
    await Promise.all([first, second]);

    expect(registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(readRow()?.endpoint).toBe("https://push.example/new");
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

  it("opens the IndexedDB mirror at version 2, so an empty v1 database gains the state store on upgrade", async () => {
    const open = vi.fn(() => {
      throw new Error("storage denied");
    });
    vi.stubGlobal("indexedDB", { open });
    const registration = fakeRegistration(null);
    registration.pushManager.subscribe.mockResolvedValue(fakeSubscription("https://push.example/new"));
    installServiceWorker(registration);

    await enablePush();

    expect(open).toHaveBeenCalledWith("m4code.push", 2);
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

  it("leaves localStorage alone when the service worker is mid-update and never becomes ready", async () => {
    vi.useFakeTimers();
    try {
      writeRow(storedRow());
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          ready: new Promise<ServiceWorkerRegistration>(() => {}),
          getRegistration: () => Promise.resolve(undefined),
        },
        configurable: true,
        writable: true,
      });

      const pending = registerPush("env-alpha");
      // Flush the microtasks so getRegistration() answers and the ready-wait timeout gets scheduled.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;

      // A missing registration at startup is not an opt-out: the stored row survives for the next connect.
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
      expect(mocks.call).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits out a mid-update service worker, then tells open hosts before clearing a dropped subscription", async () => {
    const stored = storedRow();
    writeRow(stored);
    const registration = fakeRegistration(null);
    Object.defineProperty(navigator, "serviceWorker", {
      value: { ready: Promise.resolve(registration), getRegistration: () => Promise.resolve(undefined) },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({ environments: { "env-alpha": env({ id: "env-alpha", name: "Alpha" }) } });
    mocks.call.mockResolvedValue(null);

    await registerPush("env-alpha");

    expect(mocks.call).toHaveBeenCalledWith("push.unsubscribe", { endpoint: stored.endpoint }, "env-alpha");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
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
