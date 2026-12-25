// The protocol types: edited by hand, shared by the host and the client.

/**
 * How spending compares with the share of the window that has passed, with a five-point deadband.
 */
export type Pace = { "kind": "unknown" } | { "kind": "onPace" } | { "kind": "ahead", points: number, } | { "kind": "behind", points: number, };
