// The protocol types: edited by hand, shared by the host and the client.

export type ToolDetails = { command: string | null, stdout: string | null, stderr: string | null, output: string | null, elapsed_ms: number | null, exit_code: number | null, 
/**
 * A display terminal stays live after its Bash call returns, until `terminal_exit`.
 */
terminal_running: boolean, end_line: number | null, server: string | null, request: string | null, response: string | null, };
