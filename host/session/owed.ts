import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";

import type { SessionHost } from "./ports.ts";
import { isUnsettled } from "./rules.ts";

export type Origins = ReadonlyMap<number, EntryOrigin>;

/** What a conversation still owes the store, since its last save, and its subscribers, since the last publish. */
export class Owed {
  /** The first entry changed since the last save. */
  #unsaved: number | null = null;
  /** Entries below `published` changed since the last publish. Rows past it go out as appends. */
  readonly #changed = new Set<number>();
  /** How many entries subscribers have been told about. */
  published: number;

  constructor(published = 0) {
    this.published = published;
  }

  changed(at: number): void {
    if (at < this.published) this.#changed.add(at);
    this.unsavedFrom(at);
  }

  unsavedFrom(at: number): void {
    this.#unsaved = Math.min(this.#unsaved ?? at, at);
  }

  /** Whether subscribers have not heard everything yet. */
  waits(length: number): boolean {
    return length !== this.published || this.#changed.size > 0;
  }

  /** End the tools still running, leaving background ones alone unless `background`. Whether there was one. */
  settleTools(entries: Entry[], background: boolean): boolean {
    let settled = false;
    for (const [at, entry] of entries.entries()) {
      if (!("Tool" in entry) || !isUnsettled(entry.Tool) || (entry.Tool.background && !background)) continue;
      entries[at] = { Tool: { ...entry.Tool, status: "Ended" } };
      this.changed(at);
      settled = true;
    }
    return settled;
  }

  /** Send what changed since the last publish: a cut if rows were taken back, each changed row once, in order, then the
   * rows added since. */
  publish(host: SessionHost, id: string, entries: readonly Entry[], origins?: Origins): void {
    if (entries.length < this.published) {
      host.publishThread({ type: "truncate", threadId: id, len: entries.length }, id);
      this.published = entries.length;
    }
    const rows = [...this.#changed].filter((at) => at < this.published).sort((a, b) => a - b);
    this.#changed.clear();
    for (let at = this.published; at < entries.length; at++) rows.push(at);
    for (const index of rows) {
      const entry = entries[index];
      const origin = origins?.get(index);
      if (entry !== undefined) host.publishThread({ type: "entry", threadId: id, index, entry, ...(origin === undefined ? {} : { origin }) }, id);
    }
    this.published = entries.length;
  }

  /** Store what changed since the last save. Whether anything had. */
  save(host: SessionHost, id: string, entries: readonly Entry[], origins?: Origins): boolean {
    const from = this.#unsaved;
    if (from === null) return false;
    this.#unsaved = null;
    const changed = entries.slice(from).map((entry, index): [number, Entry] => [from + index, entry]);
    host.db.saveEntries(id, changed, entries.length, origins);
    return true;
  }
}
