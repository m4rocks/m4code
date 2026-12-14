import type { ToolCall } from "@/protocol/ToolCall";

import type { ActivityStep, FoldedItem } from "../timeline/fold.logic";
import type { TimelineRow } from "../timeline/timeline.logic";

/**
 * Find in session (the old app's `Act::Find`): every row's own words, so a match in a folded tool result or a thought
 * is found like one in an answer. Pure, so the panel and a test agree on what counts as text.
 */

function toolText(call: ToolCall): string {
  return [
    call.title,
    call.details?.command ?? "",
    call.details?.stdout ?? "",
    call.details?.stderr ?? "",
    call.details?.output ?? "",
    ...call.content.map((part) =>
      "Text" in part
        ? part.Text
        : "Diff" in part
          ? `${part.Diff.path}\n${part.Diff.new}`
          : part.Image.mime,
    ),
  ].join("\n");
}

function stepText(step: ActivityStep): string {
  return step.kind === "tool" ? toolText(step.call) : step.text;
}

/** Everything a row would say if it were open: the answer, the thought, the call and what it returned. */
function rowText(row: TimelineRow): string {
  switch (row.kind) {
    case "user":
    case "agent":
    case "notice":
    case "boundary":
      return row.text;
    case "work":
      return row.items
        .map((item) => (item.kind === "thought" ? item.text : toolText(item.call)))
        .join("\n");
  }
}

/** The rows whose text holds every word of the query, in the order they appear. Empty query: no matches. */
export function matchesFor(rows: TimelineRow[], query: string): number[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return [];
  const found: number[] = [];
  rows.forEach((row, index) => {
    const text = rowText(row).toLowerCase();
    if (words.every((word) => text.includes(word))) found.push(index);
  });
  return found;
}

/** Indices into a folded timeline (rows and activity blocks) whose text holds every word of `query`. */
export function matchesForFolded(
  items: ReadonlyArray<FoldedItem | { kind: "starting"; key: string }>,
  query: string,
): number[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return [];
  const found: number[] = [];
  items.forEach((item, index) => {
    if (item.kind === "starting") return;
    const text =
      item.kind === "row"
        ? rowText(item.row).toLowerCase()
        : item.kind === "subagents"
          ? item.group.notices.map((notice) => notice.text).join("\n").toLowerCase()
          : item.block.steps.map(stepText).join("\n").toLowerCase();
    if (words.every((word) => text.includes(word))) found.push(index);
  });
  return found;
}

/** Where the cursor lands after a step: wraps in both directions over however many matches there are. */
export function stepped(cursor: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return ((cursor + delta) % count + count) % count;
}
