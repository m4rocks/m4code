import { expect, test } from "vite-plus/test";

import { Thread } from "../harness/thread/thread.ts";
import { NativeChildren, type ParentSession } from "./children.ts";

/** A parent session with just what the children's lines need: its own conversation. */
function parent() {
  const thread = new Thread();
  const nothing = () => undefined;
  const host = {
    db: { thread: () => ({ title: "Audit" }), insertThread: nothing, setStatus: nothing, setTitle: () => false },
    newThread: () => ({ id: "child" }),
    publishNew: nothing,
    publishRow: nothing,
    setCurrentStep: nothing,
  };
  const children = new NativeChildren({
    host, thread, id: "parent", adapter: { name: "Codex", harness: "codex", protocol: { ignoreUpdate: () => false, rewriteUpdate: (update: unknown) => update } }, folder: () => "/", changed: nothing, schedule: nothing,
  } as unknown as ParentSession);
  const lines = () => thread.entries.flatMap((entry) => ("Notice" in entry ? [entry.Notice.text] : []));
  return { children, lines };
}

const state = (name: string) => ({ sessionUpdate: "subagent_update", sessionId: "s", title: "Audit", state: { state: name, stopReason: "end_turn" } });
const message = (words: string) => ({
  sessionUpdate: "session_message", senderSessionId: "p", recipientSessionId: "s", content: [{ type: "text", text: words }],
});

test("an agent's own subagent gets a line for each new run and each message while it works", () => {
  const { children, lines } = parent();
  children.announce(state("running"));
  // The prompt that started it has its card already.
  children.onSessionUpdate("s", message("Audit it"));
  expect(lines()).toEqual(["Spawned subagent Audit (Codex)."]);
  children.onSessionUpdate("s", message("And the tests"));
  children.announce(state("idle"));
  children.announce(state("running"));
  children.announce(state("idle"));
  // A message that sets a finished one going says so once, not again when it starts to run.
  children.onSessionUpdate("s", message("Once more"));
  children.announce(state("running"));
  expect(lines().slice(1)).toEqual([
    "Messaged subagent Audit (Codex).",
    "Resumed subagent Audit (Codex).",
    "Resumed subagent Audit (Codex).",
  ]);
});
