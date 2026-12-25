import { v7 as uuidv7 } from "../../base/uuid.ts";
import type { Entry } from "@/protocol/Entry";
import type { ToolCall } from "@/protocol/ToolCall";

/** The id prefix of the synthetic tool call that records a harness adapter starting. */
const HARNESS_START_ID_PREFIX = "m4code:start:";

export function newCall(id: string): ToolCall {
  return { id, title: "", kind: "", status: "Pending", content: [], locations: [], subagent: null };
}

export function notice(text: string, error: boolean): Entry {
  return { Notice: { text, error } };
}

/** A line about a subagent, linked to its session. */
export function subagentNotice(text: string, threadId: string): Entry {
  return { Notice: { text, error: false, threadId } };
}

/** Shown as the turn's first tool call: a harness adapter started. */
export function adapterStarted(harnessName: string): Entry {
  return { Tool: { ...newCall(`${HARNESS_START_ID_PREFIX}${uuidv7()}`), title: `Starting ${harnessName}`, kind: "other", status: "Done" } };
}

/** Whether `call` is the host's synthetic record that a harness adapter started. */
export function isHarnessStart(call: ToolCall): boolean {
  return call.id.startsWith(HARNESS_START_ID_PREFIX);
}

/**
 * The entry without the pictures in a tool's result, leaving where each one was. They are most of a long conversation's
 * size and show only once the tool is opened, so a client that says it can asks for each then (`threads.toolImage`).
 */
export function withoutImages(entry: Entry): Entry {
  if (!("Tool" in entry) || !entry.Tool.content.some((part) => "Image" in part)) return entry;
  const content = entry.Tool.content.map((part) => ("Image" in part ? { Image: { mime: part.Image.mime, data: "" } } : part));
  return { Tool: { ...entry.Tool, content } };
}

/**
 * A conversation as plain text, newest last, for another session to read or for a hand-off summary: the last `last`
 * entries at or after `after`, without thoughts, notices or boundaries.
 */
export function transcriptOf(entries: readonly Entry[], after: number, last: number): string {
  const from = Math.max(entries.length - last, after <= entries.length ? after : 0, 0);
  const lines: string[] = [];
  for (const entry of entries.slice(from)) {
    if ("User" in entry) lines.push(`User: ${entry.User}`);
    else if ("Agent" in entry) lines.push(`Agent: ${entry.Agent}`);
    else if ("Tool" in entry && !isHarnessStart(entry.Tool)) lines.push(`[${entry.Tool.kind}: ${entry.Tool.title}]`);
  }
  return lines.join("\n\n");
}
