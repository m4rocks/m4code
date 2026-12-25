// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";

/** A session's own say on completion review: off, an automatic reviewer, or a model. */
export type ReviewChoice = "none" | "auto" | { harness: Harness, id: string, };
