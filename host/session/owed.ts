import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";

import type { SessionHost } from "./ports.ts";
import { isUnsettled } from "./rules.ts";

export type Origins = ReadonlyMap<number, EntryOrigin>;

/** What a conversation still owes the store, since its last save, and its subscribers, since the last publish. */
export class Owed {
  /** Exact rows dirtied since the last save, so an update to an earlier tool row never rewrites the tail. */
  readonly #dirty = new Set<number>();
  /** A range rewrite (e.g. truncation/cut) starting at this index. */
  #unsavedFrom: number | null = null;
  /** Entries below `published` changed since the last publish. Rows past it go out as appends. */
  readonly #changed = new Set<number>();
  /** How many entries subscribers have been told about. */
  published: number;

  constructor(published = 0) {
    this.published = published;
  }

  changed(at: number): void {
    if (at < this.published) this.#changed.add(at);
    if (this.#unsavedFrom === null || at < this.#unsavedFrom) this.#dirty.add(at);
  }

  unsavedFrom(at: number): void {
    this.#unsavedFrom = Math.min(this.#unsavedFrom ?? at, at);
  }

  /** Whether subscribers have not heard everything yet. */
  waits(length: number): boolean {
    return length !== this.published || this.#changed.size > 0;
  }

  /** True when every entry change has already been flushed to SQLite. */
  get isClean(): boolean {
    return this.#unsavedFrom === null && this.#dirty.size === 0;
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
    const from = this.#unsavedFrom;
    if (from === null && this.#dirty.size === 0) return false;
    this.#unsavedFrom = null;
    const changed: [number, Entry][] = [];
    if (this.#dirty.size > 0) {
      const limit = from === null ? entries.length : Math.min(from, entries.length);
      const sorted = [...this.#dirty].filter((at) => at < limit).sort((a, b) => a - b);
      this.#dirty.clear();
      for (const index of sorted) {
        const entry = entries[index];
        if (entry !== undefined) changed.push([index, entry]);
      }
    }
    if (from !== null) {
      for (let index = from; index < entries.length; index++) {
        changed.push([index, entries[index]!]);
      }
    }
    host.db.saveEntries(id, changed, entries.length, origins);
    return true;
  }
}
