import { createHash } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { testKey } from "../test/sign.ts";
import { Blake2b } from "./blake2b.ts";
import { downloadRelease, findRelease, type UpdateSource } from "./download.ts";
import { Updater } from "./updater.ts";
import { compareVersions, newerRelease, targetsFor } from "./manifest.ts";
import { Verifier } from "./minisign.ts";

const key = testKey();
const file = Buffer.from("the installer ".repeat(1000));

const check = (signature: string, data: Uint8Array = file, version = "1.2.0", publicKey = key.publicKey) => {
  const verifier = new Verifier(publicKey, signature);
  verifier.update(data.subarray(0, 100));
  verifier.update(data.subarray(100));
  verifier.finish(version);
};

/** A signature with one of its four lines changed. */
function edited(signature: string, line: number, change: (text: string) => string): string {
  const lines = Buffer.from(signature, "base64").toString().split("\n");
  lines[line] = change(lines[line]!);
  return Buffer.from(lines.join("\n")).toString("base64");
}

describe("Blake2b", () => {
  it("agrees with OpenSSL around every block boundary, however it is fed", () => {
    const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7 + 3) % 256));
    for (const length of [0, 1, 127, 128, 129, 255, 256, 257, 1000]) {
      const whole = createHash("blake2b512").update(data.subarray(0, length)).digest("hex");
      for (const step of [1, 17, 128, 1000]) {
        const hash = new Blake2b();
        for (let at = 0; at < length; at += step) hash.update(data.subarray(at, Math.min(at + step, length)));
        expect(hash.digest().toString("hex"), `${length} in ${step}`).toBe(whole);
      }
    }
  });
});

describe("Verifier", () => {
  it("takes a signed file, prehashed or not, with or without a v on the version", () => {
    expect(() => check(key.sign(file, "1.2.0"))).not.toThrow();
    expect(() => check(key.sign(file, "v1.2.0", false))).not.toThrow();
  });

  it("refuses a changed file, another key, another version and a changed comment", () => {
    const signature = key.sign(file, "1.2.0");
    const changed = Buffer.from(file);
    changed[500] = 0;
    expect(() => check(signature, changed)).toThrow("does not match");
    expect(() => check(signature, file, "1.2.0", testKey().publicKey)).toThrow("another key");
    expect(() => check(signature, file, "1.3.0")).toThrow("is for version 1.2.0");
    expect(() => check(edited(signature, 2, (text) => text.replace("1.2.0", "1.3.0")), file, "1.3.0")).toThrow("comment that was changed");
  });

  it("refuses a signature that records no version, and what is no signature", () => {
    expect(() => check(key.sign(file, null))).toThrow("does not say which version");
    expect(() => check("")).toThrow("can read");
    expect(() => check(edited(key.sign(file, "1.2.0"), 1, () => "AAAA"))).toThrow("can read");
  });
});

describe("manifest", () => {
  const feed = (version: string, platforms: object = { "windows-x86_64": { url: "https://x/setup.exe", signature: "s" } }) => ({ version, platforms });
  const windows = targetsFor("win32", "x64");

  it("orders versions, prereleases before their release", () => {
    const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-beta.4", "1.0.0-beta.10", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
    for (let i = 1; i < order.length; i++) {
      expect(compareVersions(order[i - 1]!, order[i]!)).toBeLessThan(0);
      expect(compareVersions(order[i]!, order[i - 1]!)).toBeGreaterThan(0);
    }
    expect(compareVersions("v1.0.0", "1.0.0+5")).toBe(0);
    expect(() => compareVersions("soon", "1.0.0")).toThrow("not a version");
  });

  it("names this machine's download, the more exact name first", () => {
    expect(windows).toEqual(["windows-x86_64-nsis", "windows-x86_64"]);
    expect(targetsFor("darwin", "arm64")).toEqual(["darwin-aarch64-app", "darwin-aarch64"]);
    const two = { "windows-x86_64": { url: "https://x/a", signature: "a" }, "windows-x86_64-nsis": { url: "https://x/b", signature: "b" } };
    expect(newerRelease(feed("1.1.0", two), "1.0.0", windows)?.url).toBe("https://x/b");
  });

  it("offers nothing that is not newer, and refuses a feed it cannot trust", () => {
    expect(newerRelease(feed("1.0.0"), "1.0.0", windows)).toBeNull();
    expect(newerRelease(feed("0.9.0"), "1.0.0", windows)).toBeNull();
    expect(() => newerRelease({}, "1.0.0", windows)).toThrow("no version");
    expect(() => newerRelease(feed("2.0.0", {}), "1.0.0", windows)).toThrow("no download");
    expect(() => newerRelease(feed("2.0.0", { "windows-x86_64": { url: "http://x/a", signature: "a" } }), "1.0.0", windows)).toThrow("HTTPS");
    const local = feed("2.0.0", { "windows-x86_64": { url: "http://127.0.0.1:8797/a", signature: "a" } });
    expect(() => newerRelease(local, "1.0.0", windows)).toThrow("HTTPS");
    expect(newerRelease(local, "1.0.0", windows, true)?.version).toBe("2.0.0");
    expect(() => newerRelease(feed("2.0.0", { "windows-x86_64": { url: "http://127.0.0.1.evil/a", signature: "a" } }), "1.0.0", windows, true)).toThrow("HTTPS");
  });
});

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

  /** A download that arrives in the given parts and then, with `open`, never ends. */
  const serving = (parts: Uint8Array[], open = false, everyMs = 0): typeof globalThis.fetch => async (_url, init) =>
    new Response(
      new ReadableStream({
        async start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
          for (const part of parts) {
            await new Promise((resolve) => setTimeout(resolve, everyMs));
            controller.enqueue(part);
          }
          if (!open) controller.close();
        },
      }),
    );

  it("hands over only what the signature covers", async () => {
    const got = await downloadRelease(source(serving([file.subarray(0, 10), file.subarray(10)])), release);
    expect(got.bytes.equals(file)).toBe(true);
    await expect(downloadRelease(source(serving([file.subarray(1)])), release)).rejects.toThrow("does not match");
  });

  it("says in words that a download broke off, and keeps why", async () => {
    const broken = async () =>
      new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("net::ERR_INCOMPLETE_CHUNKED_ENCODING")) }));
    await expect(downloadRelease(source(broken), release)).rejects.toThrow("The download was interrupted. Try again. (net::ERR_INCOMPLETE_CHUNKED_ENCODING)");
  });

  it("gives up on a download that stops arriving, but not on a slow one", async () => {
    await expect(downloadRelease(source(serving([file.subarray(0, 10)], true), 100), release)).rejects.toThrow("stopped arriving");
    const parts = [0, 1, 2, 3].map((i) => file.subarray((i * file.length) / 4, ((i + 1) * file.length) / 4));
    await expect(downloadRelease(source(serving(parts, false, 60), 150), release)).resolves.toBeDefined();
  });

  it("reads the feed and says when the server cannot be asked", async () => {
    const answering = (status: number, body: string | null = null): typeof globalThis.fetch => async () => new Response(body, { status });
    await expect(findRelease(source(answering(204)))).resolves.toBeNull();
    await expect(findRelease(source(answering(500)))).rejects.toThrow("500");
    const feed = JSON.stringify({ version: "1.1.0", platforms: { "windows-x86_64": { url: release.url, signature: release.signature } } });
    await expect(findRelease(source(answering(200, feed)))).resolves.toEqual(release);
  });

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
