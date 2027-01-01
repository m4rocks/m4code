/** Sends each capture Hex finishes to the one session the `hex_session` setting names. */
import { join } from "node:path";

import { Effect } from "effect";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { messageOf } from "../base/errors.ts";
import type { Host } from "../host.ts";
import { newMessage } from "../threads/create.ts";
import { capturesFolder, newCaptures, readCapture } from "./captures.ts";

const EVERY = "1 second";
const ASK_SIGN_IN_AGAIN_MS = 15_000;

/** One time the user chose a session. Choosing again, even the same one, makes another, so a capture made for one choice
 * never goes out under the next. */
interface Choice {
  readonly id: string | null;
  /** A capture finished before this is not for it. Only asked of those there at the first look: the folder may be on a
   * drive whose clock differs. */
  since: number;
  /** Those there at the first look that could not be read then. Null until that look. */
  doubted: Set<string> | null;
  /** Null until Hex's folder was first read. */
  folder: string | null;
  /** What was there before, or has been sent since. */
  seen: Set<string>;
  /** Each question about a signed-out agent may run its CLI, so it waits for this moment. */
  askSignInAt: number;
}

export interface HexForwarder {
  /** One look at the captures. The caller must not overlap two. */
  readonly look: Effect.Effect<void>;
  readonly stop: () => void;
}

export function hexForwarder(host: Host, now: () => number = Date.now): HexForwarder {
  const choose = (): Choice => ({ id: host.settings.current.hex_session, since: now(), doubted: null, folder: null, seen: new Set(), askSignInAt: 0 });
  let choice = choose();
  /** The choice each capture was found under. Its time alone does not say, as Hex may write its marker again. */
  const foundUnder = new Map<string, Choice>();
  // Heard as it happens: between two looks the user may choose another session and come back.
  const stop = host.events.subscribe(({ event }) => {
    if (event.type === "settings" && host.settings.current.hex_session !== choice.id) choice = choose();
  });
  const logged = new Set<string>();

  const logOnce = (what: string, why: string): Effect.Effect<void> => {
    const line = `${what}: ${why}`;
    if (logged.has(line)) return Effect.void;
    logged.add(line);
    return Effect.logWarning(`could not forward ${what}`, { why });
  };

  /** The session to send to, while `mine` is still the user's choice. One that is gone or closed, or a subagent, turns
   * forwarding off. */
  const target = (mine: Choice): ThreadSummary | null => {
    if (host.sessions.closing || choice !== mine || mine.id === null) return null;
    const thread = host.db.thread(mine.id);
    if (thread !== null && thread.closedAt === null && thread.parentId === null) return thread;
    host.settings.set([["hex_session", null]], false);
    return null;
  };

  /** Whether captures wait for now. The session looks for an open question itself too, as one may come up before it gets
   * the message; waiting here keeps the capture out of its queue. */
  const held = (mine: Choice, thread: ThreadSummary): boolean =>
    thread.status === "needsYou" || (host.harnesses.isSignedOut(thread.harness) && now() < mine.askSignInAt);

  /** True when the captures after this one must wait, to stay in order. */
  const forward = (mine: Choice, folder: string, name: string) =>
    Effect.gen(function* () {
      const thread = target(mine);
      // Before the capture is read, which can be large, and before its picture is stored: neither may repeat each second.
      if (thread === null || held(mine, thread)) return true;
      const capture = yield* Effect.tryPromise({ try: () => readCapture(join(folder, name)), catch: messageOf });
      if (capture === null) return false;
      const signedOut = yield* host.harnesses.refuseSignedOut(thread.harness).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      if (signedOut !== null) {
        mine.askSignInAt = now() + ASK_SIGN_IN_AGAIN_MS;
        yield* logOnce(name, signedOut);
        return true;
      }
      // Anything may have changed while we waited. Nothing below waits.
      const current = target(mine);
      if (current === null || current.harness !== thread.harness || held(mine, current)) return true;
      const { image } = capture;
      const attachments = image === null ? [] : [host.attachments.add(image.bytes, image.name, image.mime)];
      const words = image === null ? capture.text : `${capture.text}\n\n[image 1: ${image.name}]`;
      host.sessions.deliver(current.id, newMessage(words, { attachments }), host.settings.current.follow_up === "steer", true);
      mine.seen.add(name);
      return false;
    });

  const look = Effect.gen(function* () {
    const mine = choice;
    if (target(mine) === null) return;
    const folder = yield* Effect.tryPromise({ try: () => capturesFolder(), catch: messageOf });
    if (folder === null) return;
    if (mine.folder !== folder) {
      // Hex moved to another folder: what is already there is not for this session either.
      if (mine.folder !== null) mine.since = now();
      mine.doubted = null;
      mine.folder = folder;
      mine.seen = new Set();
    }
    const found = yield* Effect.tryPromise({ try: () => newCaptures(folder, mine.seen), catch: messageOf });
    if (found === null) return;
    for (const { name, finishedAt } of found) {
      const path = join(folder, name);
      // Also when the user chose again during the look, except for one finished since: that is for the new choice.
      const ours = finishedAt !== null && (choice === mine || Math.floor(finishedAt) <= choice.since);
      if (ours && !foundUnder.has(path)) foundUnder.set(path, mine);
    }
    if (choice !== mine) return;
    const first = mine.doubted === null;
    const doubted = (mine.doubted ??= new Set(found.flatMap(({ name, finishedAt }) => (finishedAt === null ? [name] : []))));
    for (const { name, finishedAt } of found) {
      if (finishedAt === null) {
        yield* logOnce(name, "it cannot be read");
        continue;
      }
      const early = (first || doubted.has(name)) && Math.floor(finishedAt) <= mine.since;
      if (early || foundUnder.get(join(folder, name)) !== mine) mine.seen.add(name);
    }
    for (const { name, finishedAt } of found) {
      if (finishedAt === null || mine.seen.has(name)) continue;
      const wait = yield* forward(mine, folder, name).pipe(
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
  return { look, stop };
}

export const forwardHex = (host: Host): Effect.Effect<never> =>
  Effect.suspend(() => {
    const { look, stop } = hexForwarder(host);
    return Effect.ensuring(Effect.forever(Effect.andThen(look, Effect.sleep(EVERY))), Effect.sync(stop));
  });
