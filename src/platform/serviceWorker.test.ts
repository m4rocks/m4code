import { readFileSync } from "node:fs";

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Handler = (event: unknown) => void;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
let kept: Map<string, Response>;
let network: ReturnType<typeof vi.fn>;
let onFetch: Handler;

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map([["/", html("kept")]]);
  network = vi.fn();
  const handlers: Record<string, Handler> = {};
  const self = { addEventListener: (name: string, run: Handler) => (handlers[name] = run), location: { origin: "https://app" } };
  const cache = {
    match: async (key: string) => kept.get(key)?.clone(),
    put: async (key: string, response: Response) => void kept.set(key, response),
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
