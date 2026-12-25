import { readFileSync } from "node:fs";

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Handler = (event: unknown) => void;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
let kept: Map<string, Response>;
let network: ReturnType<typeof vi.fn<(request: unknown) => Promise<Response>>>;
let onFetch: Handler;

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map([["/", html("kept")]]);
  network = vi.fn();
  const handlers: Record<string, Handler> = {};
  const self = { addEventListener: (name: string, run: Handler) => (handlers[name] = run), location: { origin: "https://app" } };
  const cache = {
    match: async (key: unknown) => kept.get(typeof key === "string" ? key : (key as { url: string }).url)?.clone(),
    put: async (key: unknown, response: Response) => void kept.set(typeof key === "string" ? key : (key as { url: string }).url, response),
    keys: async () => [...kept.keys()],
    delete: async (key: unknown) => kept.delete(typeof key === "string" ? key : (key as { url: string }).url),
  };
  // The worker is served as it is, outside the bundle, so it is run here the same way.
  new Function("self", "caches", "fetch", readFileSync("public/sw.js", "utf8"))(self, { open: async () => cache }, network);
  onFetch = handlers.fetch!;
});

afterEach(() => vi.useRealTimers());

function launch(): Promise<Response> {
  let answer: Promise<Response> | undefined;
  onFetch({
    request: { method: "GET", url: "https://app/", mode: "navigate" },
    respondWith: (response: Promise<Response>) => (answer = response),
    waitUntil: () => undefined,
  });
  return answer!;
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
  answer(html("new"));
  await vi.advanceTimersByTimeAsync(0);
  expect(await kept.get("/")!.text()).toBe("new");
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
