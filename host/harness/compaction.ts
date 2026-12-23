import type { Harness } from "@/protocol/Harness";

import { at, count, text } from "../base/json.ts";

/** Below this many context tokens an uncached re-read costs little, and the system prompt and tools, which a summary
 * cannot shrink, make up most of it. Idle compaction would trade detail for almost nothing. */
export const MIN_IDLE_TOKENS = 40_000;

/** What agents say about a compaction, in one form: that it began, or that it ended and why it failed. */
export type CompactionNews =
  | { readonly state: "started"; readonly call: string | null }
  /** `error` is null when it worked, and empty when the agent gave no reason. */
  | { readonly state: "ended"; readonly error: string | null };

const ended = (error: string | null): CompactionNews => ({ state: "ended", error });

/** What an update says about a compaction: ACP's own status, or the form adapters put their agent's words in. */
export function compactionNews(update: unknown): CompactionNews | null {
  switch (at(update, "sessionUpdate")) {
    case STARTED:
      return { state: "started", call: text(at(update, "toolCallId")) };
    case ENDED:
      return ended(text(at(update, "error")));
    case "compaction_update":
      return statusNews(update);
    default:
      return null;
  }
}

function statusNews(update: unknown): CompactionNews | null {
  switch (at(update, "status")) {
    case "started":
    case "in_progress":
      return { state: "started", call: null };
    case "completed":
      return ended(null);
    case "cancelled":
      return ended("it was stopped.");
    case "failed":
      return ended(text(at(update, "error")) ?? text(at(update, "error", "message")) ?? "");
    default:
      return null;
  }
}

/** Some agents report compaction as a tool call. Later updates may only carry the call's id. */
export function callNews(update: unknown): CompactionNews {
  const status = at(update, "status");
  if (status === "completed") return ended(null);
  if (status === "failed") return ended(text(at(update, "rawOutput")) ?? "");
  return { state: "started", call: text(at(update, "toolCallId")) };
}

const STARTED = "_m4code/compacting";
const ENDED = "_m4code/compacted";

/** The news as an update, for an adapter that rewrites what its agent says. */
export function compactionUpdate(news: CompactionNews): object {
  if (news.state === "started") return { sessionUpdate: STARTED, ...(news.call === null ? {} : { toolCallId: news.call }) };
  return { sessionUpdate: ENDED, ...(news.error === null ? {} : { error: news.error }) };
}

/**
 * How long the prompt cache lasts after a turn, in minutes. Codex keeps its own for 30. For reported writes, the
 * shortest lifetime counts when a prefix mixes them. Takes the SDK's field and its ACP spelling.
 */
export function cacheMinutes(harness: Harness, usage: unknown): number | null {
  const writes = at(usage, "cacheCreation") ?? at(usage, "cache_creation");
  if ((count(at(writes, "ephemeral_5m_input_tokens")) ?? 0) > 0) return 5;
  if ((count(at(writes, "ephemeral_1h_input_tokens")) ?? 0) > 0) return 60;
  return harness === "codex" ? 30 : null;
}
