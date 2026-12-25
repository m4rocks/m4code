// The protocol types: edited by hand, shared by the host and the client.

/**
 * Result of `harness.install` or `harness.signIn`: a PTY terminal streaming the install or sign-in flow.
 */
export type HarnessActionTerminal = { terminalId: string, command: string, };
