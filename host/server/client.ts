import type { Effect } from "effect";

import type { RpcError } from "../base/errors.ts";
import type { Identity } from "./auth.ts";

/** One `mesh.event` / `mesh.resync` notification pumped to a client through its outbox, in order with its replies. */
export interface MeshOutgoing {
  readonly method: "mesh.event" | "mesh.resync";
  readonly params: unknown;
}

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
  /** Queue a mesh notification for this socket, behind whatever already waits. Absent on virtual clients. */
  readonly sendMesh?: (message: MeshOutgoing) => void;
}

/** Answers one call. */
export type Dispatch = (client: Client, method: string, params: unknown) => Effect.Effect<unknown, RpcError>;
