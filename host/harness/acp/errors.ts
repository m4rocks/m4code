import { Data } from "effect";

import { at, text } from "../../base/json.ts";

/** An error an agent answered with, with the metadata that tells a recovery what to do. */
export interface AgentError {
  readonly code: number | null;
  readonly message: string;
  readonly data: unknown;
}

/** A request that got no result: the words to show, and the JSON-RPC code when the agent sent one. */
export class RequestError extends Data.TaggedError("RequestError")<{ readonly message: string; readonly code?: number | null }> {}

const SAYS_SIGNED_OUT = [
  "authentication required",
  "authentication_error",
  "invalid api key",
  "run /login",
  "not logged in",
  "not logged into",
  "not authenticated",
  "not signed in",
  "isn't signed in",
  "please log in",
  "please login",
  "please sign in",
  "token expired",
  "token has expired",
  "expired token",
  "invalid_grant",
  "refresh_token_reused",
  "refresh_token_expired",
  "refresh token has already been used",
  "refresh token expired",
  "refresh token has expired",
  "invalid refresh token",
  "refresh token is invalid",
  "refresh token revoked",
];

/** ACP's error code for "authentication required". */
const AUTH_REQUIRED = -32000;

export function looksLikeAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  const has = (part: string) => lower.includes(part);
  if (SAYS_SIGNED_OUT.some(has)) return true;
  // Generic HTTP 401 / "unauthorized" errors often come from an MCP server or tool call rather than the harness.
  if (["mcp", "tool call", "tool execution"].some(has)) return false;
  return ["unauthorized", "http 401", "status 401"].some(has);
}

export function authenticationRequired(error: AgentError): boolean {
  return error.code === AUTH_REQUIRED || looksLikeAuthError(error.message);
}

/**
 * What to show for a JSON-RPC error: its own message, or the detail an adapter puts in `data.message` when its message
 * is only the generic "Internal error" (codex-acp reports an exhausted Codex plan that way).
 */
export function errorDetail(message: string, data: unknown): string {
  return (message.toLowerCase() === "internal error" && text(at(data, "message"))?.trim()) || message;
}
