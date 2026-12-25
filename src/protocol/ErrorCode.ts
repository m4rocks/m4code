// The protocol types: edited by hand, shared by the host and the client.

/**
 * Stable failure codes; the message is shown verbatim.
 */
export type ErrorCode = "bad_request" | "not_found" | "unauthorized" | "forbidden" | "conflict" | "unsupported" | "too_large" | "failed";
