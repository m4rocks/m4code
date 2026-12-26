import { readFileSync } from "node:fs";

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Handler = (event: unknown) => void;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
let kept: Map<string, Response>;
let network: ReturnType<typeof vi.fn<(request: unknown) => Promise<Response>>>;
let onFetch: Handler;
let onInstall: Handler;

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map([["/", html("kept")]]);
  network = vi.fn();
  const handlers: Record<string, Handler> = {};
  const self = {
    addEventListener: (name: string, run: Handler) => (handlers[name] = run),
    location: { origin: "https://app" },
    skipWaiting: async () => {},
  };
  const cache = {
    match: async (key: unknown) => kept.get(typeof key === "string" ? key : (key as { url: string }).url)?.clone(),
    put: async (key: unknown, response: Response) => void kept.set(typeof key === "string" ? key : (key as { url: string }).url, response),
    keys: async () => [...kept.keys()],
    delete: async (key: unknown) => kept.delete(typeof key === "string" ? key : (key as { url: string }).url),
  };
  // The worker is served as it is, outside the bundle, so it is run here the same way.
  new Function("self", "caches", "fetch", readFileSync("public/sw.js", "utf8"))(self, { open: async () => cache }, network);
  onFetch = handlers.fetch!;
  onInstall = handlers.install!;
});

afterEach(() => vi.useRealTimers());

function install(): Promise<unknown> {
  let work: Promise<unknown> | undefined;
  onInstall({ waitUntil: (promise: Promise<unknown>) => (work = promise) });
  return work!;
}

function launch(): Promise<Response> {
  let answer: Promise<Response> | undefined;
  onFetch({
    request: { method: "GET", url: "https://app/", mode: "navigate" },
    respondWith: (response: Promise<Response>) => (answer = response),
    waitUntil: () => undefined,
  });
  return answer!;
}

function launchWithWork(): { response: Promise<Response>; work: () => Promise<unknown> } {
  let answer: Promise<Response> | undefined;
  const waits: Promise<unknown>[] = [];
  onFetch({
    request: { method: "GET", url: "https://app/", mode: "navigate" },
    respondWith: (response: Promise<Response>) => (answer = response),
    waitUntil: (promise: Promise<unknown>) => waits.push(Promise.resolve(promise)),
  });
  return { response: answer!, work: () => Promise.all(waits) };
}

it("opens with the network's page when it answers in time", async () => {
  network.mockResolvedValue(html("new"));
  expect(await (await launch()).text()).toBe("new");
});

it("opens with the kept page on a slow network, and keeps the late one for next time", async () => {
  let answer = (_response: Response) => {};
  network.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const opened = launch();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await (await opened).text()).toBe("kept");
  kept.set("/assets/new.js", new Response("new"));
  answer(html('<script src="/assets/new.js"></script>'));
  await vi.advanceTimersByTimeAsync(0);
  expect(await kept.get("/")!.text()).toContain("/assets/new.js");
});

it("opens with the kept page offline", async () => {
  network.mockRejectedValue(new Error("offline"));
  expect(await (await launch()).text()).toBe("kept");
});

it("waits for a slow network when it has kept nothing", async () => {
  kept.clear();
  let answer = (_response: Response) => {};
  network.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const opened = launch();
  await vi.advanceTimersByTimeAsync(5000);
  answer(html("new"));
  expect(await (await opened).text()).toBe("new");
});

it("keys static assets by pathname and precaches assets referenced in fresh HTML", async () => {
  const js = (body: string) => new Response(body, { headers: { "content-type": "application/javascript" } });
  network.mockImplementation(async (req: unknown) => {
    const url = typeof req === "string" ? req : (req as { url: string }).url;
    if (url.endsWith("/assets/app-123.js")) return js("console.log(1)");
    return html('<script type="module" src="/assets/app-123.js"></script>');
  });

  // Launch fetches fresh HTML and precaches /assets/app-123.js under its pathname key.
  expect(await (await launch()).text()).toContain("/assets/app-123.js");
  await vi.advanceTimersByTimeAsync(0);
  expect(kept.has("/assets/app-123.js")).toBe(true);

  // Subsequent asset request with a different Request object hits the pathname cache with zero network calls.
  network.mockClear();
  let assetAnswer: Promise<Response> | undefined;
  onFetch({
    request: { method: "GET", url: "https://app/assets/app-123.js", mode: "cors" },
    respondWith: (response: Promise<Response>) => (assetAnswer = response),
    waitUntil: () => undefined,
  });
  expect(await (await assetAnswer!).text()).toBe("console.log(1)");
  expect(network).not.toHaveBeenCalled();
});

it("precaches the page and the assets its HTML references on install", async () => {
  const js = (body: string) => new Response(body, { headers: { "content-type": "application/javascript" } });
  network.mockImplementation(async (req: unknown) => {
    const url = typeof req === "string" ? req : (req as { url: string }).url;
    if (url.endsWith("/assets/app-123.js")) return js("console.log(1)");
    return html('<script type="module" src="/assets/app-123.js"></script>');
  });

  await install();
  expect(await kept.get("/")!.text()).toContain("/assets/app-123.js");
  expect(kept.has("/assets/app-123.js")).toBe(true);
});

it("installs even when precaching fails", async () => {
  network.mockRejectedValue(new Error("offline"));
  await install();
  expect(await kept.get("/")!.text()).toBe("kept");
});

it("keeps the previous page when any referenced asset fails on install", async () => {
  network.mockImplementation(async (req: unknown) => {
    const url = typeof req === "string" ? req : (req as { url: string }).url;
    if (url.endsWith("/assets/missing.js")) return new Response("gone", { status: 404 });
    return html('<script type="module" src="/assets/missing.js"></script>');
  });

  await install();
  expect(await kept.get("/")!.text()).toBe("kept");
  expect(kept.has("/assets/missing.js")).toBe(false);
});

it("answers a navigation as soon as the page arrives, then swaps '/' only after its assets are cached", async () => {
  const js = new Response("console.log(1)", { headers: { "content-type": "application/javascript" } });
  let releaseAsset = (_response: Response) => {};
  network.mockImplementation((req: unknown) => {
    const url = typeof req === "string" ? req : (req as { url: string }).url;
    if (url.endsWith("/assets/app-123.js")) return new Promise<Response>((resolve) => (releaseAsset = resolve));
    return Promise.resolve(html('<script type="module" src="/assets/app-123.js"></script>'));
  });

  const { response, work } = launchWithWork();
  expect(await (await response).text()).toContain("/assets/app-123.js");
  expect(await kept.get("/")!.text()).toBe("kept");

  releaseAsset(js);
  await work();
  expect(await kept.get("/")!.text()).toContain("/assets/app-123.js");
  expect(kept.has("/assets/app-123.js")).toBe(true);
});

it("keeps the previous page when the answer names no build file, as a captive portal's does", async () => {
  network.mockResolvedValue(html("<p>Sign in to Wi-Fi</p>"));
  await install();
  expect(await kept.get("/")!.text()).toBe("kept");
});

it("drops old build files past the limit, but none the kept or the new page names", async () => {
  kept.set("/", html('<script src="/assets/kept.js"></script>'));
  kept.set("/assets/kept.js", new Response("kept"));
  kept.set("/assets/shared.js", new Response("shared"));
  for (let n = 0; n < 400; n++) kept.set(`/assets/old-${n}.js`, new Response("old"));
  network.mockImplementation(async (request: unknown) => {
    const url = typeof request === "string" ? request : (request as { url: string }).url;
    if (url.startsWith("/assets/")) return new Response("new", { headers: { "content-type": "application/javascript" } });
    return html('<script src="/assets/shared.js"></script><script src="/assets/new.js"></script>');
  });
  await install();
  expect(kept.has("/assets/kept.js")).toBe(true);
  expect(kept.has("/assets/shared.js")).toBe(true);
  expect(kept.has("/assets/new.js")).toBe(true);
  expect(kept.has("/assets/old-0.js")).toBe(false);
});

it("does not let another request drop a file a refresh under way has checked", async () => {
  const js = () => new Response("new", { headers: { "content-type": "application/javascript" } });
  let release = (_response: Response) => {};
  kept.set("/assets/checked.js", new Response("checked"));
  for (let n = 0; n < 399; n++) kept.set(`/assets/old-${n}.js`, new Response("old"));
  network.mockImplementation((request: unknown) => {
    const url = typeof request === "string" ? request : (request as { url: string }).url;
    if (url.endsWith("/assets/slow.js")) return new Promise<Response>((resolve) => (release = resolve));
    if (url.includes("/assets/")) return Promise.resolve(js());
    return Promise.resolve(html('<script src="/assets/checked.js"></script><script src="/assets/slow.js"></script>'));
  });

  const refreshing = install();
  await vi.advanceTimersByTimeAsync(0);
  let other: Promise<Response> | undefined;
  onFetch({
    request: { method: "GET", url: "https://app/assets/other.js", mode: "cors" },
    respondWith: (response: Promise<Response>) => (other = response),
    waitUntil: () => undefined,
  });
  await other;
  await vi.advanceTimersByTimeAsync(0);
  release(js());
  await refreshing;
  expect(kept.has("/assets/checked.js")).toBe(true);
});
