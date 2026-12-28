import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { Entry } from "@/protocol/Entry";
import type { GithubState } from "@/protocol/GithubState";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { NO_CACHE_USAGE } from "../harness/thread/usage.ts";
import type { Db } from "../store/db.ts";
import type { EventBus } from "./events.ts";

/**
 * What is true of a session right now beyond what the store holds, and the way every session's row and state reach the
 * clients: read back from the store after a write, so nobody sees what another writer's change had already replaced.
 */
export class LiveSessions {
  readonly #db: Db;
  readonly #events: EventBus;
  /** Whether a limited session carries on by itself. */
  readonly #resumes: (thread: ThreadSummary) => boolean;
  readonly #states = new Map<string, ThreadState>();
  /** When each session's prompt cache is estimated to expire (ms). */
  readonly #cacheDeadlines = new Map<string, number>();
  /** What each running session is doing: a tool's title or "Thinking…". */
  readonly #steps = new Map<string, string>();
  /** Sessions whose model-written title has not arrived yet: the row shows the provisional one meanwhile. */
  readonly #titlePending = new Set<string>();
  /** Sessions with a message steered into their turn that their agent has taken no step since. */
  readonly #unheard = new Set<string>();

  constructor(db: Db, events: EventBus, resumes: (thread: ThreadSummary) => boolean) {
    this.#db = db;
    this.#events = events;
    this.#resumes = resumes;
  }

  /** A row from the store with what only the running host knows. */
  decorate(thread: ThreadSummary): ThreadSummary {
    const step = this.#steps.get(thread.id);
    let row: ThreadSummary = step === undefined ? thread : { ...thread, currentStep: step };
    if (this.#titlePending.has(thread.id)) row = { ...row, titlePending: true };
    if (thread.status !== "limited") return row;
    const resets = this.#db.limitReset(thread.id);
    return { ...row, ...(resets === null ? {} : { limitResetsAt: resets }), resumes: this.#resumes(thread) };
  }

  /** Publish a session's row as it now reads in the store. */
  publishRow(id: string): ThreadSummary | null {
    const stored = this.#db.thread(id);
    if (stored === null) return null;
    const thread = this.decorate(stored);
    this.publishNew(thread);
    return thread;
  }

  /** Publish a session that was just added, as it was given. */
  publishNew(thread: ThreadSummary): void {
    this.#events.publish({ type: "thread", seq: this.#events.nextSeq(), thread });
  }

  /** The row goes out only when the words change. */
  setStep(id: string, step: string | null): void {
    if (step === null ? !this.#steps.delete(id) : this.#steps.get(id) === step) return;
    if (step !== null) this.#steps.set(id, step);
    this.publishRow(id);
  }

  /** The row goes out only when the pending state changes. */
  setTitlePending(id: string, pending: boolean): void {
    if (pending === this.#titlePending.has(id)) return;
    if (pending) this.#titlePending.add(id);
    else this.#titlePending.delete(id);
    this.publishRow(id);
  }

  setUnheard(id: string, unheard: boolean): void {
    if (unheard) this.#unheard.add(id);
    else this.#unheard.delete(id);
  }

  isUnheard(id: string): boolean {
    return this.#unheard.has(id);
  }

  state(id: string): ThreadState {
    const live = this.#states.get(id) ?? {
      plan: [],
      commands: [],
      config: [],
      modes: [],
      mode: null,
      cacheUsage: NO_CACHE_USAGE,
      pending: [],
      queued: this.#db.queued(id),
      turnStartedAt: null,
      checkpoints: this.#db.checkpoints(id),
      turns: this.#db.turnSpans(id),
      configErrors: [],
      attachedGithub: [],
      linkedSessions: [],
    };
    return { ...live, attachedGithub: this.#db.attachedGithub(id), linkedSessions: this.#db.linkedSessions(id) };
  }

  setState(id: string, state: ThreadState): void {
    this.#states.set(id, state);
  }

  publishState(id: string): void {
    const state = this.state(id);
    if (this.#states.has(id)) this.#states.set(id, state);
    this.#events.publishThread({ type: "state", threadId: id, state }, id);
  }

  setCacheDeadline(id: string, deadline: number | null): void {
    if (deadline === null) this.#cacheDeadlines.delete(id);
    else this.#cacheDeadlines.set(id, deadline);
  }

  cacheDeadline(id: string): number | null {
    return this.#cacheDeadlines.get(id) ?? null;
  }

  /** Whether the session's prompt cache is known to have expired. */
  isCacheCold(id: string, now: number): boolean {
    const deadline = this.#cacheDeadlines.get(id);
    return deadline !== undefined && now >= deadline;
  }

  /** Entries at the end of a conversation no session holds. */
  appendEntries(id: string, added: readonly Entry[]): void {
    const start = this.#db.entryCount(id);
    const changed = added.map((entry, at) => [start + at, entry] as const);
    this.#db.saveEntries(id, changed, start + added.length);
    for (const [index, entry] of changed) this.#events.publishThread({ type: "entry", threadId: id, index, entry }, id);
  }

  attachGithub(id: string, item: AttachedGithub): boolean {
    return this.#attached(this.#db.attachGithub(id, item), id);
  }

  detachGithub(id: string, repo: string | null, pull: boolean, number: number): boolean {
    return this.#attached(this.#db.detachGithub(id, repo, pull, number), id);
  }

  setGithubStatus(id: string, repo: string | null, pull: boolean, number: number, title: string, state: GithubState): boolean {
    return this.#attached(this.#db.setGithubStatus(id, repo, pull, number, title, state), id);
  }

  link(a: string, b: string): boolean {
    if (a === b || this.#db.thread(a) === null || this.#db.thread(b) === null) return false;
    return this.#attached(this.#db.linkSessions(a, b), a, b);
  }

  unlink(a: string, b: string): boolean {
    return this.#attached(this.#db.unlinkSessions(a, b), a, b);
  }

  #attached(changed: boolean, ...ids: readonly string[]): boolean {
    if (changed) for (const id of ids) this.publishState(id);
    return changed;
  }

  /** No session holds the thread any more: the store says what its state is. */
  retire(id: string): void {
    this.#states.delete(id);
  }

  /** The thread is gone. */
  forget(id: string): void {
    this.#states.delete(id);
    this.#cacheDeadlines.delete(id);
    this.#titlePending.delete(id);
    this.setStep(id, null);
  }
}
