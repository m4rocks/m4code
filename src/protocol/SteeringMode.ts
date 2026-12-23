// The protocol types: edited by hand, shared by the host and the client.

/**
 * How a harness takes a message sent while a turn is running.
 */
export type SteeringMode = "active" | "followUp" | "queueOnly";
