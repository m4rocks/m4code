import { Effect } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "../base/errors.ts";
import { byteLength, firstBytes } from "../base/text.ts";
import { isBusy } from "../core/sessions.ts";
import { isHarnessStart, notice, transcriptOf } from "../harness/thread/entry.ts";
import { isHiddenPrompt } from "../harness/thread/prompt.ts";
import type { Host } from "../host.ts";
import { newMessage, openThread, storeThread } from "./create.ts";
import { mayFork, threadOf } from "./history.ts";
import { liveBrief } from "./move.ts";

/**
 * Continue in a fresh session: sum up the open one, start another in the same folder with the same agent and options, and
 * give it the summary as a hidden first message, so the new agent begins knowing what the last one did.
 */

/** How much of the conversation the summarizer reads, newest kept. */
const TRANSCRIPT_ENTRIES = 40;
/** What a session with no summarizing model still hands over. */
const FALLBACK_BYTES = 6_000;
const SUMMARY_PATIENCE_MS = 60_000;

const SUMMARY_SYSTEM =
  "Summarize the following coding-session conversation concisely as a handoff brief for a fresh linked session. Preserve the user's goal, key decisions, modified or relevant file paths, symbol names, errors/blockers, and clear next steps.";

/** The source's title, marked as continued, and only once. */
export function titleFor(source: string): string {
  const title = source.trim();
  if (title === "" || title === "New session") return "New session";
  return title.endsWith("(cont.)") ? title : `${title} (cont.)`;
}

const seedPrompt = (title: string, summary: string): string =>
  `[m4code notice] You are continuing work in a fresh session from "${title}". Retain the handoff summary below for the next user request. Do not write an acknowledgement or take further action.\n\n## Handoff summary\n${summary}`;

export const continueFresh = (host: Host, id: string): Effect.Effect<ThreadSummary, RpcError> =>
  Effect.gen(function* () {
    const source = yield* threadOf(host, id);
    yield* mayFork(host, source);
    // A summary would be of half a turn.
    if (isBusy(source.status)) return yield* refuse("bad_request", "Wait for the current turn to finish before continuing in a fresh session.");
    // The fresh session's first message goes to the same harness: refused when it is known signed out.
    yield* host.harnesses.refuseSignedOut(source.harness);
    const entries = host.db.entries(id);
    const summary = (yield* liveBrief(host, id)) ?? (yield* summarize(host, source.title, entries));
    const { cwd, harness, model, effort, permission, projectOnly = false } = source;
    const created = yield* storeThread(host, { cwd, harness, model, effort, permission, projectOnly, anywhere: false });
    // All of it is in place before the agent starts, which reads the conversation once.
    const title = titleFor(source.title);
    host.db.setTitle(created.id, title);
    host.db.saveEntries(created.id, [[0, notice(`Continued from "${source.title}". Handoff summary loaded.`, false)]], 1);
    const thread = { ...created, title };
    openThread(host, thread, newMessage(seedPrompt(source.title, summary), { origin: { kind: "session", id: source.id, title: source.title } }));
    host.live.link(source.id, created.id);
    return thread;
  });

/** From the model for small jobs when one is chosen, and put together from the conversation when none is or it fails: a
 * hand-off never leaves the new session with nothing. */
const summarize = (host: Host, title: string, entries: readonly Entry[]): Effect.Effect<string> =>
  Effect.gen(function* () {
    const fallback = structuredSummary(title, entries, FALLBACK_BYTES);
    const transcript = transcriptOf(entries, 0, TRANSCRIPT_ENTRIES);
    const model = host.settings.current.text_generation_model;
    if (transcript.trim() === "" || model === null) return fallback;
    const words = yield* Effect.orElseSucceed(host.complete(model, SUMMARY_SYSTEM, transcript, SUMMARY_PATIENCE_MS), () => "");
    return words.trim() || fallback;
  });

/** What a session can say about itself without a model: the prompts it was given, the tools it ran, and where it left off. */
export function structuredSummary(title: string, entries: readonly Entry[], maxBytes: number): string {
  const [prompts, tools]: [string[], string[]] = [[], []];
  let last = "";
  for (const entry of entries) {
    if ("User" in entry && !isHiddenPrompt(entry.User)) {
      const line = entry.User.split("\n").find((text) => text.trim() !== "");
      if (line !== undefined) prompts.push(line.trim().split(/\s+/).join(" "));
    } else if ("Tool" in entry && !isHarnessStart(entry.Tool) && entry.Tool.title.trim() !== "") {
      const item = `[${entry.Tool.kind}] ${entry.Tool.title.trim()}`;
      if (tools.at(-1) !== item) tools.push(item);
    } else if ("Agent" in entry && entry.Agent.trim() !== "") last = entry.Agent.trim();
  }
  if (prompts.length === 0 && tools.length === 0 && last === "") return `Continuing from session "${title}" (no prior messages).`;
  let out = `### Previous session\n${title}\n`;
  if (prompts.length > 0) {
    const from = Math.max(prompts.length - 8, 0);
    out += `\n### User requests\n${prompts.slice(from).map((prompt, at) => `${from + at + 1}. ${prompt}\n`).join("")}`;
  }
  if (tools.length > 0) out += `\n### Key tool activity\n${tools.slice(-12).map((item) => `- ${item}\n`).join("")}`;
  if (last !== "") out += `\n### Latest assistant response\n${last}\n`;
  return byteLength(out) <= maxBytes ? out.trimEnd() : `${firstBytes(out, maxBytes).trimEnd()}…`;
}
