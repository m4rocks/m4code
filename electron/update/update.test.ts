import { describe, expect, it } from "vite-plus/test";

import { type UpdateSource } from "../../host/update/download.ts";
import { testKey } from "../../host/update/test-sign.ts";
import { Updater } from "./updater.ts";

const key = testKey();
const file = Buffer.from("the installer ".repeat(1000));

describe("download", () => {
  const source = (fetch: typeof globalThis.fetch, stallMs = 5_000): UpdateSource => ({
    endpoint: "https://x/latest.json",
    publicKey: key.publicKey,
    current: "1.0.0",
    targets: ["windows-x86_64"],
    fetch,
    stallMs,
  });
  const release = { version: "1.1.0", url: "https://x/setup.exe", signature: key.sign(file, "1.1.0") };

  it("rechecks the feed when an update is pending and keeps it if the check fails", async () => {
    const file2 = Buffer.from("newer-installer-bytes");
    const sig2 = key.sign(file2, "1.2.0");
    let currentFeed: string | Error | null = JSON.stringify({
      version: "1.1.0",
      platforms: { "windows-x86_64": { url: "https://x/1.1.0.exe", signature: release.signature } },
    });
    const fetcher: typeof globalThis.fetch = async (url) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (target.endsWith("latest.json")) {
        if (currentFeed instanceof Error) throw currentFeed;
        if (currentFeed === null) return new Response(null, { status: 204 });
        return new Response(currentFeed, { status: 200 });
      }
      return new Response(target.includes("1.2.0") ? file2 : file, { status: 200 });
    };
    const updater = new Updater({
      source: () => source(fetcher),
      stopForUpdate: async () => async () => undefined,
      install: async () => undefined,
      restart: () => undefined,
    });
    await expect(updater.check()).resolves.toBe("1.1.0");
    // A transient feed error keeps the already-downloaded 1.1.0 ready.
    currentFeed = new Error("offline");
    await expect(updater.check()).resolves.toBe("1.1.0");
    // A newer release replaces the pending download.
    currentFeed = JSON.stringify({
      version: "1.2.0",
      platforms: { "windows-x86_64": { url: "https://x/1.2.0.exe", signature: sig2 } },
    });
    await expect(updater.check()).resolves.toBe("1.2.0");
    // A clean empty feed (withdrawn update) clears the pending download.
    currentFeed = null;
    await expect(updater.check()).resolves.toBeNull();
  });
});
