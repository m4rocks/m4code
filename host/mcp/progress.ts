import type { PlanItem } from "@/protocol/PlanItem";

import { failure, type Failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { charCount } from "../base/text.ts";

export const MAX_PROGRESS_ITEMS = 50;
export const MAX_PROGRESS_TEXT = 200;
export const PROGRESS_STATUSES = ["pending", "in_progress", "completed"] as const;

/** Validate the whole replacement before touching the live checklist. Only an explicit empty array clears it. */
export function progressPlan(args: unknown): PlanItem[] | Failure {
  const items = at(args, "items");
  if (!Array.isArray(items) || items.length > MAX_PROGRESS_ITEMS) {
    return failure(`Give an items array with at most ${MAX_PROGRESS_ITEMS} tasks.`);
  }
  const plan: PlanItem[] = [];
  for (const item of items) {
    const label = text(at(item, "text"));
    const status = text(at(item, "status"));
    if (!label?.trim() || charCount(label) > MAX_PROGRESS_TEXT) {
      return failure(`Task ${plan.length + 1} needs non-empty text of at most ${MAX_PROGRESS_TEXT} characters.`);
    }
    if (!status || !PROGRESS_STATUSES.some((value) => value === status)) {
      return failure(`Task ${plan.length + 1} needs a status of ${PROGRESS_STATUSES.join(", ")}.`);
    }
    plan.push({ text: label.trim(), status });
  }
  return plan;
}
