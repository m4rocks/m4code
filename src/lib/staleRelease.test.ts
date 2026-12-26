import { MessageChannel as NodeChannel } from "node:worker_threads";

import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vite-plus/test";

import { reloadIfStaleRelease } from "./staleRelease";

const mocks = vi.hoisted(() => ({ warming: false }));
vi.mock("@/lib/warm", () => ({ warming: () => mocks.warming }));

const page = (script: string) =>
  new Response(`<!doctype html><script type="module" src="${script}"></script>`, {
    headers: { "content-type": "text/html" },
  });

let reload: MockInstance;
let network: MockInstance;
let openCache: MockInstance;
let matchCache: MockInstance;

beforeEach(() => {
  mocks.warming = false;
  sessionStorage.clear();
  const entry = document.createElement("script");
  entry.setAttribute("type", "module");
  entry.setAttribute("src", "/assets/index-old.js");
  // Attaching a module script makes happy-dom try to load it; answer the entry lookup without connecting it.
  vi.spyOn(document, "querySelector").mockImplementation(() =>
    entry as unknown as ReturnType<typeof document.querySelector>,
  );
  reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  network = vi.fn();
  vi.stubGlobal("fetch", network);
  matchCache = vi.fn(async () => page("/assets/index-new.js"));
  openCache = vi.fn(async () => ({ match: matchCache }));
  vi.stubGlobal("caches", { open: openCache });
});

afterEach(() => {
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("does not reload offline", async () => {
  network.mockRejectedValue(new Error("offline"));
  await reloadIfStaleRelease();
  expect(reload).not.toHaveBeenCalled();
});

it("does not reload when the page still names the running release", async () => {
  network.mockResolvedValue(page("/assets/index-old.js"));
  await reloadIfStaleRelease();
  expect(network).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store" }));
  expect(reload).not.toHaveBeenCalled();
});

it("does not reload for HTML without a matching entry module script", async () => {
  network.mockResolvedValue(
    new Response('<html><body>Sign in to Wi-Fi<script type="module" src="/assets/portal.js"></script></body></html>', {
      headers: { "content-type": "text/html" },
    }),
  );
  await reloadIfStaleRelease();
  expect(reload).not.toHaveBeenCalled();
});

/** A service worker that answers a refresh at once, as it does when it has finished keeping the release. */
function worker() {
  const asked: unknown[] = [];
  // Every browser has it; this test environment does not.
  vi.stubGlobal("MessageChannel", NodeChannel);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      controller: {
        postMessage: (message: unknown, [port]: MessagePort[]) => {
          asked.push(message);
          port!.postMessage(null);
        },
      },
    },
  });
  return asked;
}

it("reloads once the page names a new entry and the worker has kept that release", async () => {
  const asked = worker();
  network.mockResolvedValue(page("/assets/index-new.js"));
  await reloadIfStaleRelease();
  expect(asked).toEqual([{ type: "refresh" }]);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem("m4code.reloadedForRelease")).not.toBeNull();
});

it("keeps the working page when the worker could not keep the new release", async () => {
  worker();
  matchCache.mockResolvedValue(page("/assets/index-old.js"));
  network.mockResolvedValue(page("/assets/index-new.js"));
  await reloadIfStaleRelease();
  expect(reload).not.toHaveBeenCalled();
});

it("reloads without a service worker, which leaves nothing to keep", async () => {
  network.mockResolvedValue(page("/assets/index-new.js"));
  await reloadIfStaleRelease();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("does not reload a second time within a minute", async () => {
  sessionStorage.setItem("m4code.reloadedForRelease", String(Date.now()));
  network.mockResolvedValue(page("/assets/index-new.js"));
  await reloadIfStaleRelease();
  expect(network).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("does not reload while warming parts", async () => {
  mocks.warming = true;
  network.mockResolvedValue(page("/assets/index-new.js"));
  await reloadIfStaleRelease();
  expect(network).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});
