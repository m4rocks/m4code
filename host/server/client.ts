import type { Effect } from "effect";

import type { RpcError } from "../base/errors.ts";
import type { Identity } from "./auth.ts";

/** One connected client, as the calls it makes see it. */
export interface Client {
  /** Names the socket, for the terminals and language servers it opens. */
  readonly connection: string;
  readonly identity: Identity;
  /** The sessions whose events it receives. */
  readonly subscriptions: Set<string>;
  /** It takes growing text as what was added to it. */
  appends: boolean;
  /** It loads pictures itself, so entries go out without them. */
  lazyImages: boolean;
  /** Whether the socket has closed: what a call opened for it must not outlive it. */
  readonly isGone: () => boolean;
  /** The proxied origin a relayed call came from, when one did: terminal ownership follows it instead of the device. */
  readonly proxyOrigin?: string;
}

/** Answers one call. */
export type Dispatch = (client: Client, method: string, params: unknown) => Effect.Effect<unknown, RpcError>;
