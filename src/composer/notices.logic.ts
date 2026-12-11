import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

/** What the strip at the top of the message box says about a session that is stuck. */
export type StatusNotice =
  | { kind: "limited"; reason: string; behavior: string }
  | { kind: "failed"; reason: string };

/** What m4code does about a spent usage window (the setting under Usage limits), in the strip's words. */
export function limitBehavior(policy: LimitPolicy, harnessName: (harness: Harness) => string): string {
  switch (policy.kind) {
    case "pause":
      return "Paused until you send a message";
    case "autoResume":
      return "Carries on by itself when the window resets";
    case "handoff":
      return `Hands off to ${harnessName(policy.harness)}`;
  }
}

/** The status strip for a failed or limited session; nothing for one that can be talked to as usual. */
export function statusNotice(
  thread: Pick<ThreadSummary, "status" | "statusReason"> | undefined,
  policy: LimitPolicy,
  harnessName: (harness: Harness) => string,
): StatusNotice | null {
  if (thread?.status === "limited") {
    return {
      kind: "limited",
      reason: thread.statusReason ?? "The usage limit was reached",
      behavior: limitBehavior(policy, harnessName),
    };
  }
  if (thread?.status === "failed") return { kind: "failed", reason: thread.statusReason ?? "The turn failed" };
  return null;
}
