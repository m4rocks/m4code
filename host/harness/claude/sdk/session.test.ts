import { expect, test } from "vite-plus/test";

import { ClaudeSession } from "./session.ts";

/** A session on a Claude that holds its queued messages until a test has it read them. */
function session() {
  const waiting = new Set<string>();
  const input: { push: (message: { uuid?: string; priority?: string }) => void; close: () => void } = {
    push: (message) => {
      if (message.priority === "now") waiting.add(message.uuid!);
    },
    close: () => undefined,
  };
  const runtime = {
    cancelAsyncMessage: async (uuid: string) => waiting.delete(uuid),
    interrupt: async () => undefined,
  };
  const bridge = { notify: () => undefined, request: async () => null };
  // Built past its private constructor, to hand it messages with no CLI behind it.
  type Built = Pick<ClaudeSession, "prompt" | "steer" | "cancel"> & { handleMessage: (message: object) => Promise<void> };
  const Session = ClaudeSession as unknown as new (...parts: unknown[]) => Built;
  const made = new Session("s1", ".", bridge, "auto", input, new AbortController(), runtime);
  const say = (words: string) => [{ type: "text", text: words }];
  const result = () => made.handleMessage({ type: "result", subtype: "success", is_error: false, usage: {} });
  return { made, say, result, read: () => waiting.clear() };
}

test("a recallable steer Claude never read is withdrawn and named when the turn ends", async () => {
  const { made, say, result } = session();
  const turn = made.prompt(say("go"));
  expect(await made.steer(say("a report"), true)).toEqual({ outcome: "injected" });
  // The user's own steer is left for Claude to run.
  await made.steer(say("and this"));
  await result();
  expect(await turn).toMatchObject({ stopReason: "end_turn", _meta: { m4code: { unreadSteers: ["a report"] } } });
});

test("a steer Claude read is not named, and Stop withdraws one it had not", async () => {
  const { made, say, result, read } = session();
  const first = made.prompt(say("go"));
  await made.steer(say("a report"), true);
  read();
  await result();
  expect(await first).not.toHaveProperty("_meta");
  const second = made.prompt(say("go on"));
  await made.steer(say("another report"), true);
  await made.cancel();
  await result();
  expect(await second).toMatchObject({ stopReason: "cancelled", _meta: { m4code: { unreadSteers: ["another report"] } } });
});
