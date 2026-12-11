import { describe, expect, it } from "vite-plus/test";

import { httpBase } from "./upload";

describe("httpBase", () => {
  it("maps the socket URL to the host's HTTP origin", () => {
    expect(httpBase("ws://127.0.0.1:8734/ws")).toBe("http://127.0.0.1:8734");
    expect(httpBase("wss://host.example/ws?token=abc")).toBe("https://host.example");
  });
});
