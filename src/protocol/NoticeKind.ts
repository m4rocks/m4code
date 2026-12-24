// The protocol types: edited by hand, shared by the host and the client.

/**
 * An operation owns one notice row from start to completion, even across session replacement.
 */
export type NoticeKind = "Compaction" | "Handoff" | "Review";
