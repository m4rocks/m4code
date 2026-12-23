// The protocol types: edited by hand, shared by the host and the client.

/**
 * The attention state the session list shows as an icon. Never a sort key or a group (D42).
 */
export type ThreadStatus = "stopped" | "starting" | "idle" | "working" | "needsYou" | "failed" | "limited";
