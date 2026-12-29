import { describe, expect, it } from "vite-plus/test";
import { encode } from "uqr";

import { pairingLink, renderTerminalQr } from "./pair.ts";

const LINK = "https://code.m4.rocks/?host=myhost.ts.net%3A8743&code=123456";

describe("renderTerminalQr", () => {
  it("renders a non-empty half-block code of only blocks, spaces and newlines", () => {
    const qr = renderTerminalQr(LINK);
    expect(qr).not.toBe("");
    expect(qr).toMatch(/^[█▀▄ \n]+$/);
    expect(qr).toContain("█");
  });

  it("is deterministic", () => {
    expect(renderTerminalQr(LINK)).toBe(renderTerminalQr(LINK));
  });

  it("puts two module rows on each line, all lines as wide as the code, with a quiet zone", () => {
    const { size } = encode(LINK, { border: 2 });
    const lines = renderTerminalQr(LINK).split("\n");
    expect(lines).toHaveLength(Math.ceil(size / 2));
    for (const line of lines) expect(Array.from(line)).toHaveLength(size);
    // The border rows are white, so the first line is quiet zone alone.
    expect(lines[0]).toMatch(/^ +$/);
  });

  it("renders different texts differently, URLs included", () => {
    const other = renderTerminalQr("https://code.m4.rocks/?host=myhost.ts.net%3A8743&code=654321");
    expect(other).not.toBe(renderTerminalQr(LINK));
    expect(other).toMatch(/^[█▀▄ \n]+$/);
  });
});

describe("pairingLink", () => {
  it("builds the hosted client's link for an https host, as src/pairing/pairing.ts does", () => {
    expect(pairingLink("https://myhost.ts.net:8743", "123456")).toBe(LINK);
  });

  it("builds the link for a plain http address too", () => {
    expect(pairingLink("http://100.64.0.1:8734", "123456")).toBe("https://code.m4.rocks/?host=100.64.0.1%3A8734&code=123456");
  });

  it("keeps an m4code:// link as it is, and answers null for anything else", () => {
    const link = "m4code://pair?host=abc123&code=123456";
    expect(pairingLink(link, "123456")).toBe(link);
    expect(pairingLink("ftp://example.com", "123456")).toBeNull();
  });
});
