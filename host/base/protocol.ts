import type { ErrorCode } from "@/protocol/ErrorCode";

import { refuse, type RpcError } from "./errors.ts";
import { at } from "./json.ts";

export const PROTOCOL_VERSION = 2;

/** What this host can do. A client hides what a host lacks rather than failing on it. */
export const CAPABILITIES: readonly string[] = [
  "threads", "turn-steering", "turn-steer-follow-up", "turn-queue", "approvals", "questions", "plans", "attachments", "compaction",
  "thread.snooze", "thread.pin", "thread.close", "usage.windows", "usage.pace",
  "git.status", "git.diff", "git.commit", "git.push", "git.checkpoints", "git.worktrees", "worktrees.switch", "files.read",
  "files.write", "files.search", "terminal", "skills", "github", "platform", "devices.pair", "peers", "handoff", "side-chat",
  "cards", "lsp", "session-replication-v2", "offline-snooze", "harness-updates-v1", "terminal-reattach-v1", "terminal-resume-v1",
  "peer-proxy-v1", "peer-live-v1", "warm-subscriptions-v1",
];

const CODE_NUMBERS: Readonly<Record<ErrorCode, number>> = {
  bad_request: -32602,
  not_found: -32004,
  unauthorized: -32001,
  forbidden: -32003,
  conflict: -32009,
  unsupported: -32010,
  too_large: -32013,
  failed: -32000,
};

/** JSON-RPC's number for a refusal. */
export const codeNumber = (code: ErrorCode): number => CODE_NUMBERS[code];

/** Two computers linked to each other at the same moment, and the other one's link goes on. Answered as a 409. */
export const LINKING_AT_ONCE = "Both computers are linking at once. Try again.";

/** Refuse what a host with another protocol sent. One from before versions were sent speaks version 1. */
export function versionRefusal(body: unknown): RpcError | null {
  return (at(body, "protocolVersion") ?? 1) === PROTOCOL_VERSION ? null : refuse("unsupported", "Update m4code");
}
