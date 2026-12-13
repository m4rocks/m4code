import { describe, expect, it } from "vite-plus/test";

import { parseLaunchIntent } from "./launchIntent";

describe("parseLaunchIntent", () => {
  it("is nothing for an ordinary launch or a pairing link", () => {
    expect(parseLaunchIntent("")).toBeNull();
    expect(parseLaunchIntent("?host=buzzard&code=123456")).toBeNull();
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
});
