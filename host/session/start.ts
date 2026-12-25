import { Deferred, Effect } from "effect";

import { SessionHandle, type SessionMailbox } from "./handle.ts";
import { Mailbox } from "./mailbox.ts";
import type { SessionHost } from "./ports.ts";

/**
 * Start a thread's session. `ahead` starts the agent before there is anything to send it: the session goes on reading as
 * closed until a message comes in or the agent is up, and an agent that cannot start is left for the send to report.
 */
export function startSession(host: SessionHost, threadId: string, ahead: boolean): SessionHandle {
  const mailbox: SessionMailbox = new Mailbox();
  const ended = Deferred.makeUnsafe<void>();
  // A bug in a session ends that session, not the host, and never leaves someone waiting for its end.
  host.fork(
    Effect.gen(function* () {
      // Session and agent code is the largest part of the host and is not needed until a thread starts.
      const { Session } = yield* Effect.promise(() => import("./session.ts"));
      return yield* Session.run(host, threadId, mailbox, ended, ahead);
    }).pipe(
      Effect.catchCause((cause) => Effect.logError("a session broke", { thread: threadId }, cause)),
      Effect.ensuring(
        Effect.suspend(() => {
          if (!mailbox.isClosed) host.sessions.retire(threadId, () => mailbox.close());
          return Deferred.succeed(ended, undefined);
        }),
      ),
    ),
  );
  return new SessionHandle(mailbox, Deferred.await(ended));
}
