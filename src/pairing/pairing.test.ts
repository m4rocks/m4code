import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { deviceNameFromUserAgent, isCompleteCode, isUnpaired, normalizeCode, pairingLink, pairUrl } from "./pairing";

describe("pairing", () => {
  it("puts the pair endpoint on the host's own origin", () => {
    expect(pairUrl("ws://127.0.0.1:8734/ws")).toBe("http://127.0.0.1:8734/pair");
    expect(pairUrl("wss://studio.tailnet.ts.net/ws?token=abc")).toBe("https://studio.tailnet.ts.net/pair");
  });

  it("links a phone to the hosted client with the host and code, only for an HTTPS host", () => {
    expect(pairingLink("https://viglen.vulture-anoles.ts.net:8734", "123 456")).toBe(
      "https://code.m4.rocks/?host=viglen.vulture-anoles.ts.net%3A8734&code=123456",
    );
    expect(pairingLink("http://100.64.0.5:8734", "123456")).toBeNull();
  });

  it("keeps the digits of a code as typed and stops at six", () => {
    expect(normalizeCode("123 456")).toBe("123456");
    expect(normalizeCode("12a3b4")).toBe("1234");
    expect(normalizeCode("1234567890")).toBe("123456");
    expect(isCompleteCode("123 456")).toBe(true);
    expect(isCompleteCode("12345")).toBe(false);
  });

  it("names the device after the browser that asked", () => {
    const chromeMac =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
    const safariPhone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
    const firefoxWindows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";

    expect(deviceNameFromUserAgent(chromeMac)).toBe("Chrome on macOS");
    expect(deviceNameFromUserAgent(safariPhone)).toBe("Safari on iPhone");
    expect(deviceNameFromUserAgent(firefoxWindows)).toBe("Firefox on Windows");
    expect(deviceNameFromUserAgent("")).toBe("Browser");
  });
});

describe("isUnpaired", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the token the page was opened with, so a page with one is never asked to pair", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(null, { status: auth === "Bearer t0k" ? 404 : 401 });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await isUnpaired("ws://127.0.0.1:8734/ws", "t0k")).toBe(false);
    expect(await isUnpaired("ws://127.0.0.1:8734/ws", null)).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8734/attachments/pairing");
  });
});
