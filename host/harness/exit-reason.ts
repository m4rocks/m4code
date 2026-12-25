/** Why a one-off connection ended, which arrives a moment after the requests it cut off are refused. */
import { Deferred, Effect, Option } from "effect";

import type { AgentEvent } from "./acp/connection.ts";

export type Ended = Extract<AgentEvent, { type: "exited" | "processExited" }>;

export const isEnd = (event: AgentEvent): event is Ended => event.type === "exited" || event.type === "processExited";

/** What refused requests say once the connection has ended. */
export const STOPPED = "the agent stopped";

/** Something that holds the agent's stderr open can keep the reason from arriving, so it is not waited for long. */
export const endOf = (ended: Deferred.Deferred<Ended>): Effect.Effect<Ended | null> =>
  Effect.map(Effect.timeoutOption(Deferred.await(ended), "2 seconds"), Option.getOrNull);
