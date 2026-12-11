import { describe, expect, it } from "vite-plus/test";

import type { QueuedMessage } from "@/protocol/QueuedMessage";

import { settledSends, type PendingSend } from "./pendingSends";

const send = (id: string, text: string, after: number): PendingSend => ({ id, threadId: "t", text, after, at: 0 });
const queued = (text: string): QueuedMessage => ({ id: text, text, attachments: [], createdAt: 0 });

describe("settledSends", () => {
  it("keeps a message pending until the host's own entry for it arrives", () => {
    const pending = [send("a", "fix it", 2)];
    expect(settledSends(pending, [{ User: "fix it" }, { Agent: "done" }], []).size).toBe(0);
    const caught = settledSends(pending, [{ User: "fix it" }, { Agent: "done" }, { User: "fix it" }], []);
    expect([...caught]).toEqual(["a"]);
  });

  it("gives way to the queue, which shows the message itself", () => {
    expect([...settledSends([send("a", "next", 0)], [], [queued("next")])]).toEqual(["a"]);
  });

  it("gives way to an entry whose words the host stored differently, oldest first", () => {
    const pending = [send("a", "look at @src/a.ts", 1)];
    expect([...settledSends(pending, [{ Agent: "hi" }, { User: "look at src/a.ts" }], [])]).toEqual(["a"]);
  });

  it("matches two sends of the same words to two entries, not one", () => {
    const pending = [send("a", "again", 0), send("b", "again", 0)];
    expect([...settledSends(pending, [{ User: "again" }], [])]).toEqual(["a"]);
  });
});
