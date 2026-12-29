import { Effect } from "effect";

import type { Entry } from "@/protocol/Entry";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { charCount, firstChars } from "../base/text.ts";
import { transcriptOf } from "../harness/thread/entry.ts";
import type { Db } from "../store/db.ts";
import type { Settings, TextGenerationModel } from "../store/settings.ts";

export const UNNAMED = "New session";
const SYSTEM =
  "Write a title of at most six words for the coding task below. Reply with the title only, no quotes, no trailing period.";
const EXCERPT = 2000;

/** The start of a conversation, in at most 2000 characters. */
export function titleExcerpt(entries: readonly Entry[]): string {
  const parts: string[] = [];
  let left = EXCERPT;
  for (const entry of entries) {
    if (left === 0) break;
    const [who, words] = "User" in entry ? ["User", entry.User.trim()] : "Agent" in entry ? ["Assistant", entry.Agent.trim()] : ["", ""];
    if (words === "") continue;
    const clipped = firstChars(`${who}: ${words}`, left);
    left -= charCount(clipped);
    parts.push(clipped);
  }
  return parts.length > 0 ? parts.join("\n\n") : firstChars(transcriptOf(entries, 0, 100).trim(), EXCERPT);
}

/** A model's answer as a title, or null when there is none in it. */
export function cleanTitle(raw: string): string | null {
  const line = raw.split(/\r?\n/).find((text) => text.trim() !== "");
  if (line === undefined) return null;
  const title = line
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim()
    .replace(/\.+$/, "")
    .trim();
  return title === "" ? null : firstChars(title, 120);
}

export interface TitlesNeeds {
  readonly db: Db;
  readonly settings: () => Settings;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  readonly publishRow: (threadId: string) => void;
  /** Mark the row as waiting on a model's title, so the client can say so while the provisional one shows. */
  readonly titlePending: (threadId: string, pending: boolean) => void;
  /** Tell the session's agent its new name, if it runs. `fromPrompt` marks a title settled from the first prompt,
   * which only an agent that opted in is told. */
  readonly rename: (threadId: string, title: string, fromPrompt: boolean) => void;
  /** Ask a model for a short text. */
  readonly complete: (model: TextGenerationModel, system: string, prompt: string) => Effect.Effect<string, Failure>;
}

/** Naming sessions after what they are about. */
export class Titles {
  readonly #needs: TitlesNeeds;
  /** Sessions already named once by this host. */
  readonly #named = new Set<string>();

  constructor(needs: TitlesNeeds) {
    this.#needs = needs;
  }

  /** Name a session from its first prompt: its first line cut short at once, then a model's title when one answers. */
  fromPrompt(threadId: string, prompt: string): void {
    const { db, settings, fork, publishRow, titlePending, rename, complete } = this.#needs;
    if (this.#named.has(threadId)) return;
    this.#named.add(threadId);
    if (db.thread(threadId)?.title !== UNNAMED) return;
    const line = prompt.split(/\r?\n/).find((text) => text.trim() !== "")?.trim() ?? "";
    if (line === "") return;
    const short = charCount(line) > 60 ? `${firstChars(line, 60)}…` : line;
    // Only while the session is still unnamed: a rename that arrived first wins.
    if (!db.setTitleIf(threadId, UNNAMED, short)) return;
    const model = settings().text_generation_model;
    // Mark pending before publishing when a model will write the title, so clients never see a flash of the
    // provisional title without its pending state. `titlePending` publishes the decorated row itself.
    if (model !== null) titlePending(threadId, true);
    else publishRow(threadId);
    // Tell the agent at once, ahead of its own title generation, where it opted in.
    rename(threadId, short, true);
    if (model === null) return;
    fork(
      complete(model, SYSTEM, firstChars(prompt, EXCERPT)).pipe(
        Effect.tap((raw) =>
          Effect.sync(() => {
            const title = cleanTitle(raw);
            if (title !== null && db.setTitleIf(threadId, short, title)) {
              publishRow(threadId);
              rename(threadId, title, true);
            }
          }),
        ),
        Effect.ignore,
        // Whatever the model answered, the wait is over: a failure leaves the provisional title in place.
        Effect.ensuring(Effect.sync(() => titlePending(threadId, false))),
      ),
    );
  }

  /** Write a fresh title from the conversation, and use it unless the session was renamed meanwhile. */
  regenerate(threadId: string): Effect.Effect<string, RpcError> {
    const { db, settings, publishRow, rename, complete } = this.#needs;
    return Effect.gen(function* () {
      const thread = db.thread(threadId);
      if (thread === null) return yield* refuse("not_found", "No such session.");
      const excerpt = titleExcerpt(db.entries(threadId));
      if (excerpt === "") return yield* refuse("bad_request", "This session has no messages to title yet.");
      const model = settings().text_generation_model;
      if (model === null) return yield* refuse("bad_request", "No model is available to generate a title.");
      const raw = yield* Effect.mapError(complete(model, SYSTEM, excerpt), (error) => refuse("failed", error.message));
      const title = cleanTitle(raw);
      if (title === null) return yield* refuse("failed", "The model returned an empty title.");
      if (!db.setTitleIf(threadId, thread.title, title)) {
        const current = db.thread(threadId);
        return current === null ? yield* refuse("not_found", "No such session.") : current.title;
      }
      publishRow(threadId);
      rename(threadId, title, false);
      return title;
    });
  }
}
