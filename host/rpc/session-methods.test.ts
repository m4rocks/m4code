import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";

import { AUTH_UNKNOWN, type AuthReading, SIGNED_OUT, signedInAs } from "../harness/adapter.ts";
import { createMaintenance } from "../harness/maintenance.ts";
import { closeTestHosts, testHost, type TestHost } from "../test-host.ts";

afterEach(closeTestHosts);

/** A host whose sign-in reading the test controls; every other part is the inert test default. */
const setup = (reading: () => AuthReading): Promise<TestHost> => {
  const last = new Map<Harness, AuthReading>();
  return testHost({
    outside: {
      maintenance: {
        ...createMaintenance({ fakeAgent: true, find: () => Effect.succeed(null) }),
        authReading: (adapter) =>
          Effect.sync(() => {
            const read = reading();
            last.set(adapter.harness, read);
            return read;
          }),
        lastReading: (harness) => last.get(harness) ?? AUTH_UNKNOWN,
      },
    },
  });
};

/** Mark a harness signed out the way a turn-away does: recheck its sign-in, and wait for the reading to land. */
const signOut = async (h: TestHost, harness: Harness): Promise<void> => {
  h.host.harnesses.recheckSignIn(harness);
  await vi.waitFor(() => expect(h.host.harnesses.isSignedOut(harness)).toBe(true));
};

const send = (h: TestHost, threadId: string, text = "hello") =>
  h.call(h.client(), "message.send", { threadId, text, attachments: [], steer: false });

describe("messages to a signed-out harness", () => {
  it("refuses a message before it queues, and leaves no session or history behind", async () => {
    const h = await setup(() => SIGNED_OUT);
    const thread = h.add({ harness: "claude" });
    await signOut(h, "claude");
    const refused = await send(h, thread.id);
    expect(refused).toMatchObject({ code: "unauthorized", message: "Sign in, then retry the session." });
    expect(h.host.db.queued(thread.id)).toEqual([]);
    expect(h.host.db.entries(thread.id)).toEqual([]);
    expect(h.host.sessions.running(thread.id)).toBeNull();
  });

  it("lets the message through when the re-read says the harness is signed in again", async () => {
    let reading: AuthReading = SIGNED_OUT;
    const h = await setup(() => reading);
    const thread = h.add({ harness: "claude" });
    await signOut(h, "claude");
    reading = signedInAs("dev@example.com");
    expect(await send(h, thread.id)).toMatchObject({ queued: false, outcome: "sent" });
    expect(h.host.harnesses.isSignedOut("claude")).toBe(false);
  });

  it("never blocks on a reading that says nothing", async () => {
    let reading: AuthReading = SIGNED_OUT;
    const h = await setup(() => reading);
    const thread = h.add({ harness: "claude" });
    await signOut(h, "claude");
    reading = AUTH_UNKNOWN;
    expect(await send(h, thread.id)).toMatchObject({ outcome: "sent" });
    expect(h.host.harnesses.isSignedOut("claude")).toBe(false);
  });

  it("refuses a new session with a first message, but not one without", async () => {
    const h = await setup(() => SIGNED_OUT);
    await signOut(h, "claude");
    const before = h.host.db.threads().length;
    const refused = await h.call(h.client(), "threads.create", {
      cwd: null,
      harness: "claude",
      prompt: "hello",
      attachments: [],
      side: false,
      worktree: false,
    });
    expect(refused).toMatchObject({ code: "unauthorized", message: "Sign in, then retry the session." });
    expect(h.host.db.threads()).toHaveLength(before);
    // No first message, no refusal: the session is created and starts when a message comes.
    const created = await h.call(h.client(), "threads.create", {
      cwd: null,
      harness: "claude",
      attachments: [],
      side: false,
      worktree: false,
    });
    expect(created).toMatchObject({ harness: "claude" });
    expect(h.host.db.threads()).toHaveLength(before + 1);
  });

  it("refuses a handoff to a signed-out harness, leaving the session where it is", async () => {
    const h = await setup(() => SIGNED_OUT);
    const thread = h.add({ harness: "claude" });
    await signOut(h, "codex");
    const refused = await h.call(h.client(), "threads.setHarness", { id: thread.id, harness: "codex" });
    expect(refused).toMatchObject({ code: "unauthorized", message: "Sign in, then retry the session." });
    expect(h.host.db.thread(thread.id)?.harness).toBe("claude");
  });

  it("refuses continuing in a fresh session on a signed-out harness, with no fallback", async () => {
    const h = await setup(() => SIGNED_OUT);
    const thread = h.add({ harness: "claude" });
    await signOut(h, "claude");
    const before = h.host.db.threads().length;
    const refused = await h.call(h.client(), "threads.continueFresh", { id: thread.id });
    expect(refused).toMatchObject({ code: "unauthorized", message: "Sign in, then retry the session." });
    expect(h.host.db.threads()).toHaveLength(before);
  });
});
