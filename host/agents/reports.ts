import type { Entry } from "@/protocol/Entry";

/** The start of its last turn: everything after the last prompt it was given. */
function lastTurn(entries: readonly Entry[], since: number): readonly Entry[] {
  const tail = entries.slice(since);
  return tail.slice(tail.findLastIndex((entry) => "User" in entry) + 1);
}

/** The pieces of one answer back together: it can be split by a tool call that ended while it streamed, even mid-sentence or
 * inside a code block. Only two pieces with no space between them get a line break, so messages do not run into a word. */
function joined(entries: readonly Entry[]): string {
  let said = "";
  for (const entry of entries) {
    if (!("Agent" in entry) || entry.Agent.trim() === "") continue;
    if (said !== "" && !/\s$/.test(said) && !/^\s/.test(entry.Agent)) said += "\n";
    said += entry.Agent;
  }
  return said.trim();
}

/** What a session said in its latest turn since entry `since`. */
export const saidInLastTurn = (entries: readonly Entry[], since: number): string | null =>
  joined(lastTurn(entries, since)) || null;

/** Everything a session said since entry `since`, over however many prompts, a blank line between their answers. */
export function saidSince(entries: readonly Entry[], since: number): string | null {
  const answers: Entry[][] = [[]];
  for (const entry of entries.slice(since)) {
    if ("User" in entry) answers.push([]);
    else answers.at(-1)!.push(entry);
  }
  return answers.map(joined).filter(Boolean).join("\n\n") || null;
}

/** Why each turn since entry `since` failed that another prompt followed. */
export function failedBefore(entries: readonly Entry[], since: number): string[] {
  const tail = entries.slice(since);
  const followed = tail.findLastIndex((entry) => "User" in entry);
  return tail.slice(0, Math.max(followed, 0)).flatMap((entry) => ("Notice" in entry && entry.Notice.error ? [entry.Notice.text] : []));
}

/** An error notice that ends the reported stretch: the turn was cut short right after it, so the report says so. */
export function endedInError(entries: readonly Entry[], from: number): string | null {
  const last = entries.at(-1);
  return entries.length > from && last !== undefined && "Notice" in last && last.Notice.error ? last.Notice.text : null;
}

/** The last thing a session said, for a glance at how far it is. */
export function lastSaid(entries: readonly Entry[]): string | null {
  const last = lastTurn(entries, 0).findLast((entry) => "Agent" in entry && entry.Agent.trim() !== "");
  return last !== undefined && "Agent" in last ? last.Agent.trim() : null;
}

/** The work of a child that somebody waits for. */
export interface Turn {
  /** How many entries there were when its latest message went in: the turn has not run until something follows. */
  readonly at: number;
  /** Where its report starts: before `at` when a follow-up took over a report that had not been sent. */
  readonly from: number;
  /** Its report was taken: by whoever waited, or by the watcher that sends it. */
  claimed: boolean;
  /** The message the watcher sent the parent with it. */
  sent: string | null;
}

/** Entries leave when they are used; this only guards against a pile-up. */
const MAX_KEPT = 1_000;

/** Makes sure a child's report reaches its parent once, whichever of `delegate_wait` and the watcher sees the turn end
 * first, and never after the child was stopped. */
export class Reports {
  readonly #turns = new Map<string, Turn>();
  /** Where a report on its way to the parent stands, by message, while neither the queue nor a turn holds it: steered into
   * the running turn, or taken back before the parent's session got to it. */
  readonly #moving = new Map<string, "live" | "read" | "retracted">();

  /** Reports the parent may not have read yet, from before the child was given more to do. */
  readonly #superseded = new Set<string>();

  watch(child: string, at: number, from: number = at): Turn {
    const before = this.#turns.get(child)?.sent;
    if (before) {
      if (this.#superseded.size >= MAX_KEPT) this.#superseded.clear();
      this.#superseded.add(before);
    }
    const turn: Turn = { at, from, claimed: false, sent: null };
    this.#turns.set(child, turn);
    return turn;
  }

  /** Whether the child was sent something more after the report in this message. */
  isSuperseded(messageId: string): boolean {
    return this.#superseded.has(messageId);
  }

  /** The child's latest work, watched or not. */
  current(child: string): Turn {
    return this.#turns.get(child) ?? this.watch(child, 0);
  }

  /** Where a report nobody has had starts, or null when nothing is owed. */
  owedFrom(child: string): number | null {
    const turn = this.#turns.get(child);
    return turn === undefined || turn.claimed ? null : turn.from;
  }

  /** The watcher's claim: `deliver` runs, and the message is remembered, unless the turn was claimed or is not the latest. */
  handOff(child: string, turn: Turn, messageId: string, deliver: () => void): boolean {
    if (this.#turns.get(child) !== turn || turn.claimed) return false;
    turn.claimed = true;
    turn.sent = messageId;
    deliver();
    return true;
  }

  /** The claim of a wait, which returns the report itself: the message the watcher already sent with it, to be taken back.
   * A newer turn, from a follow-up sent meanwhile, keeps its own report. */
  takeForWait(child: string, turn: Turn): string | null {
    if (this.#turns.get(child) !== turn) return null;
    const { sent } = turn;
    turn.claimed = true;
    turn.sent = null;
    return sent;
  }

  /** The child is gone. */
  forget(child: string): void {
    this.#turns.delete(child);
  }

  /** Nobody waits for this child any more. The message with its report, if it was sent. */
  silence(child: string): string | null {
    const turn = this.#turns.get(child);
    return turn === undefined ? null : this.takeForWait(child, turn);
  }

  /** The parent's session is about to steer a report into its turn. False when it was taken back meanwhile. */
  beginLive(messageId: string): boolean {
    if (this.#take(messageId) === "retracted") return false;
    this.#move(messageId, "live");
    return true;
  }

  /** The report could not be steered in, or its session is ending: it goes to the queue. False when it was taken back. */
  notLive(messageId: string): boolean {
    return this.#take(messageId) !== "retracted";
  }

  /** The parent's agent took up a report steered into its turn. */
  readLive(messageId: string): void {
    if (this.#moving.get(messageId) === "live") this.#moving.set(messageId, "read");
  }

  /** Whether the parent's agent has a report already. One steered in that it may yet not read does not count. */
  takeRead(messageId: string): boolean {
    if (this.#moving.get(messageId) !== "read") return false;
    this.#moving.delete(messageId);
    return true;
  }

  /** Taken back before the parent's session got to it, which then drops it. */
  retract(messageId: string): void {
    this.#move(messageId, "retracted");
  }

  #move(messageId: string, to: "live" | "retracted"): void {
    if (this.#moving.size >= MAX_KEPT) this.#moving.clear();
    this.#moving.set(messageId, to);
  }

  #take(messageId: string): "live" | "read" | "retracted" | undefined {
    const state = this.#moving.get(messageId);
    this.#moving.delete(messageId);
    return state;
  }
}
