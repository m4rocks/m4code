import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { listenForOpenedNotices, parseLaunchIntent } from "./launchIntent";

const mocks = vi.hoisted(() => ({
  adoptPushSubscription: vi.fn(),
}));

vi.mock("@/runtime/push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/push")>()),
  adoptPushSubscription: mocks.adoptPushSubscription,
}));

describe("parseLaunchIntent", () => {
  it("is nothing for an ordinary launch or a pairing link", () => {
    expect(parseLaunchIntent("")).toBeNull();
    expect(parseLaunchIntent("?host=buzzard&code=123456")).toBeNull();
    expect(parseLaunchIntent("?host=buzzard")).toBeNull();
  });

  it("opens an empty new session from the shortcut", () => {
    expect(parseLaunchIntent("?new=1")).toEqual({ kind: "new", text: "" });
  });

  it("puts every shared part in the box once", () => {
    expect(
      parseLaunchIntent("?share_title=Bug&share_text=https%3A%2F%2Fx.dev%2F1&share_url=https%3A%2F%2Fx.dev%2F1"),
    ).toEqual({ kind: "new", text: "Bug\n\nhttps://x.dev/1" });
  });

  it("opens the session a tapped notice is about", () => {
    expect(parseLaunchIntent("?thread=t-42")).toEqual({ kind: "thread", id: "t-42" });
  });

  it("opens the session on the host a tapped notice names", () => {
    expect(parseLaunchIntent("?thread=t-42&host=buzzard")).toEqual({ kind: "thread", id: "t-42", hostId: "buzzard" });
    expect(parseLaunchIntent("?thread=t-42&host=")).toEqual({ kind: "thread", id: "t-42" });
  });
});

describe("taking the intent off the address bar", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  it("strips the thread and its host once read", async () => {
    window.history.replaceState(null, "", "/?thread=t-42&host=buzzard");
    const replace = vi.spyOn(window.history, "replaceState");
    vi.resetModules();
    const module = await import("./launchIntent");
    expect(module.launchIntent).toEqual({ kind: "thread", id: "t-42", hostId: "buzzard" });
    expect(replace).toHaveBeenCalledTimes(1);
    const stripped = new URL(String(replace.mock.calls[0]?.[2]), window.location.origin);
    expect(stripped.searchParams.get("thread")).toBeNull();
    expect(stripped.searchParams.get("host")).toBeNull();
  });

  it("leaves a pairing link's host on the address bar", async () => {
    window.history.replaceState(null, "", "/?host=buzzard&code=123456");
    const replace = vi.spyOn(window.history, "replaceState");
    vi.resetModules();
    const module = await import("./launchIntent");
    expect(module.launchIntent).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("listenForOpenedNotices", () => {
  type Handler = (event: MessageEvent) => void;
  let handlers: Set<Handler>;

  beforeEach(() => {
    handlers = new Set();
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        addEventListener: (_type: string, handler: Handler) => handlers.add(handler),
        removeEventListener: (_type: string, handler: Handler) => handlers.delete(handler),
      },
      configurable: true,
      writable: true,
    });
    mocks.adoptPushSubscription.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  const post = (data: unknown): void => {
    for (const handler of handlers) handler({ data } as MessageEvent);
  };

  it("opens the thread and host a tapped notice names", () => {
    const opened: [string, string | null][] = [];
    const off = listenForOpenedNotices((id, hostId) => opened.push([id, hostId]));
    post({ type: "openThread", threadId: "t-42", hostId: "buzzard" });
    post({ type: "openThread", threadId: "t-7" });
    expect(opened).toEqual([
      ["t-42", "buzzard"],
      ["t-7", null],
    ]);
    off();
    expect(handlers.size).toBe(0);
  });

  it("adopts a push subscription the browser rotated", () => {
    const off = listenForOpenedNotices(() => {});
    post({ type: "pushchanged", subscription: { endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } } });
    expect(mocks.adoptPushSubscription).toHaveBeenCalledTimes(1);
    const subscription = mocks.adoptPushSubscription.mock.calls[0]?.[0] as PushSubscription;
    expect(subscription.endpoint).toBe("https://push.example/new");
    expect(subscription.toJSON()).toEqual({ endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } });
    off();
  });

  it("ignores messages that name no thread and no subscription", () => {
    const opened: unknown[] = [];
    const off = listenForOpenedNotices((...args) => opened.push(args));
    post({ type: "openThread" });
    post({ type: "pushchanged" });
    post({ type: "refresh" });
    post(null);
    expect(opened).toEqual([]);
    expect(mocks.adoptPushSubscription).not.toHaveBeenCalled();
    off();
  });
});

it("hears the desktop shell name a session, and no other window", () => {
  const opened = vi.fn();
  const stop = listenForOpenedNotices(opened);
  const say = (source: Window | null, data: unknown) => window.dispatchEvent(new MessageEvent("message", { source, data }));
  say(null, { type: "openThread", threadId: "t-1" });
  say(window, { type: "other", threadId: "t-1" });
  say(window, { type: "openThread", threadId: 7 });
  expect(opened).not.toHaveBeenCalled();
  say(window, { type: "openThread", threadId: "t-1" });
  expect(opened.mock.calls).toEqual([["t-1", null]]);
  stop();
  say(window, { type: "openThread", threadId: "t-2" });
  expect(opened).toHaveBeenCalledTimes(1);
});
