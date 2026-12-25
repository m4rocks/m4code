import { byteLength } from "../../base/text.ts";

const WRAPPERS = ["internal error:", "api error:", "error running remote compact task:", "error:"];
const STARTS = [
  "usage limit reached",
  "weekly usage limit reached",
  "monthly usage limit reached",
  "claude ai usage limit reached",
  "individual quota reached",
  "quota reached",
  "quota limit reached",
  "quota exhausted",
  "quota exceeded",
  "rate limit exceeded",
  "rate_limit_error",
  "429 too many requests",
  "request rejected (429)",
  "http 429",
  "provider request failed with http 429",
  // Vibe's allowance refusal (ACP error -31001, data reason "usage_limit"); a rate limit already matches above.
  "you're out of vibe allowance",
];

/**
 * The provider's own words, when an error or a short standalone reply says the usage or rate limit was hit, with the
 * wrapper the agent put around them taken off ("Internal error: ", a warning sign). Claude Code reports the same limit
 * as "You've hit your usage limit", "You've hit your 5-hour limit" or "Claude AI usage limit reached", Antigravity as
 * "Individual quota reached", sometimes as an error and sometimes as the turn's only answer, OpenCode as a
 * provider's HTTP 429 failure, and Vibe as "You're out of Vibe allowance".
 */
export function usageLimitMessage(text: string): string | null {
  let message = text.trim();
  for (let before = ""; message !== before; ) {
    before = message;
    message = message.replace(/^[^\p{Alphabetic}\p{N}]+/u, "");
    // Codex wraps the limit in the task that hit it when `/compact` runs out.
    for (const wrapper of WRAPPERS) if (message.slice(0, wrapper.length).toLowerCase() === wrapper) message = message.slice(wrapper.length);
  }
  if (message === "" || byteLength(message) > 320) return null;
  const lower = message.toLowerCase().replaceAll("\u2019", "'");
  const has = (...parts: string[]) => parts.some((part) => lower.includes(part));
  const limited =
    (lower.startsWith("you've hit your") && has("limit")) ||
    (lower.startsWith("you've reached your") && has("limit")) ||
    (lower.startsWith("5-hour ") && has("usage limit") && has("reached", "exhausted", "exceeded")) ||
    // OpenCode 2's words, which name the window between: "OpenCode Go weekly usage limit reached."
    (lower.startsWith("opencode go ") && has("usage limit reached")) ||
    lower === "429" ||
    STARTS.some((start) => lower.startsWith(start)) ||
    (lower.startsWith("429 ") && has("rate_limit", "rate limit", "quota", "usage limit", "too many requests")) ||
    (lower.startsWith("provider request failed with http ") && has("usage limit", "usagelimit", "quota", "rate limit", "rate_limit"));
  return limited ? message : null;
}
