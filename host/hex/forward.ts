/** Sends each capture Hex finishes to the one session the `hex_session` setting names. */
import { join } from "node:path";

import { Effect } from "effect";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { messageOf } from "../base/errors.ts";
import type { Host } from "../host.ts";
import { decideSteer } from "../session/rules.ts";
import { newMessage } from "../threads/create.ts";
import { type Capture, capturesFolder, newCaptures, readCapture } from "./captures.ts";

const EVERY = "1 second";
/** Each question about a signed-out agent may run its CLI, so it is not asked every second. */
const ASK_SIGN_IN_AGAIN_MS = 15_000;

/** One look at the captures. The caller must not overlap two. */
export function hexForwarder(host: Host, now: () => number = Date.now): Effect.Effect<void> {
  /** What was there when this session was chosen, or has been sent since. Null while off. */
  let baseline: { readonly id: string; readonly folder: string; readonly seen: Set<string> } | null = null;
  const logged = new Set<string>();
  let askSignInAt = 0;

  const logOnce = (what: string, why: string): Effect.Effect<void> => {
    const line = `${what}: ${why}`;
    if (logged.has(line)) return Effect.void;
    logged.add(line);
    return Effect.logWarning(`could not forward ${what}`, { why });
  };

  /** The session to send to now. One that is gone or closed, or a subagent, turns forwarding off. */
  const target = () => {
    const id = host.settings.current.hex_session;
    if (id === null) return null;
    const thread = host.db.thread(id);
    if (thread !== null && thread.closedAt === null && thread.parentId === null) return thread;
    host.settings.set([["hex_session", null]], false);
    return null;
  };

  /** Whether captures wait for now. A message would dismiss the question the user is being asked. */
  const held = (thread: ThreadSummary): boolean =>
    thread.status === "needsYou" || (host.harnesses.isSignedOut(thread.harness) && now() < askSignInAt);

  /** True when the captures after this one must wait, to stay in order. */
  const forward = (id: string, folder: string, name: string, seen: Set<string>) =>
    Effect.gen(function* () {
      const path = join(folder, name);
      const thread = target();
      // Before the capture is read, which can be large, and before its picture is stored: neither may repeat each second.
      if (thread?.id !== id || held(thread)) return true;
      const capture: Capture | null = yield* Effect.tryPromise({ try: () => readCapture(path), catch: messageOf });
      if (capture === null) return false;
      const signedOut = yield* host.harnesses.refuseSignedOut(thread.harness).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      if (signedOut !== null) {
        askSignInAt = now() + ASK_SIGN_IN_AGAIN_MS;
        yield* logOnce(name, signedOut);
        return true;
      }
      // The user may have turned it off or moved it while we waited. Nothing below waits.
      const current = target();
      if (current?.id !== id || held(current) || host.sessions.closing) return true;
      const { image } = capture;
      const attachments = image === null ? [] : [host.attachments.add(image.bytes, image.name, image.mime)];
      const words = image === null ? capture.text : `${capture.text}\n\n[image 1: ${image.name}]`;
      // A busy session is steered if the user's setting says so, but never by cancelling the turn it is in: that is for the
      // user to ask, not for a message that sends itself. It queues then.
      const plan = decideSteer(host.adapter(current.harness), attachments.length > 0);
      const steer = host.settings.current.follow_up === "steer" && plan !== "refuse" && plan !== "interruptRestart";
      seen.add(name);
      host.sessions.deliver(current.id, newMessage(words, { attachments }), steer);
      return false;
    });

  return Effect.gen(function* () {
    if (host.sessions.closing) return;
    const id = target()?.id;
    if (id === undefined) {
      baseline = null;
      return;
    }
    const folder = yield* Effect.tryPromise({ try: () => capturesFolder(), catch: messageOf });
    // Another session starts over, so it never gets a capture made for the one before it. So does another folder.
    const known = baseline?.id === id && baseline.folder === folder ? baseline.seen : null;
    const found = yield* Effect.tryPromise({ try: () => newCaptures(folder, known ?? new Set()), catch: messageOf });
    if (known === null) {
      baseline = { id, folder, seen: new Set(found) };
      askSignInAt = 0;
      return;
    }
    for (const name of found) {
      const wait = yield* forward(id, folder, name, known).pipe(
        // One bad capture must not hold back the others, or end the loop.
        Effect.catch((why) => Effect.as(logOnce(name, why), false)),
        Effect.catchDefect((defect) => Effect.as(logOnce(name, messageOf(defect)), false)),
      );
      if (wait) return;
    }
  }).pipe(
    Effect.catch((why) => logOnce("Hex captures", why)),
    Effect.catchDefect((defect) => logOnce("Hex captures", messageOf(defect))),
  );
}

export const forwardHex = (host: Host): Effect.Effect<never> =>
  Effect.suspend(() => Effect.forever(Effect.andThen(hexForwarder(host), Effect.sleep(EVERY))));
