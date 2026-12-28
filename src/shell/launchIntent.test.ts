import { describe, expect, it, vi } from "vite-plus/test";

import { listenForOpenedNotices, parseLaunchIntent } from "./launchIntent";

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

it("hears the desktop shell name a session, and no other window", () => {
  const opened = vi.fn();
  const stop = listenForOpenedNotices(opened);
  const say = (source: Window | null, data: unknown) => window.dispatchEvent(new MessageEvent("message", { source, data }));
  say(null, { type: "openThread", threadId: "t-1" });
  say(window, { type: "other", threadId: "t-1" });
  say(window, { type: "openThread", threadId: 7 });
  expect(opened).not.toHaveBeenCalled();
  say(window, { type: "openThread", threadId: "t-1" });
  expect(opened.mock.calls).toEqual([["t-1"]]);
  stop();
  say(window, { type: "openThread", threadId: "t-2" });
  expect(opened).toHaveBeenCalledTimes(1);
});
