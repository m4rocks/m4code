import { create } from "zustand";

import type { Entry } from "@/protocol/Entry";
import type { Event } from "@/protocol/Event";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Project } from "@/protocol/Project";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";

import type { ConnectionStatus } from "./rpc";

/**
 * The workspace as the client knows it. `host.hello` fills it whole; every later change arrives as one `Event`
 * and is applied in order, so a reconnect is just another `host.hello`.
 */

export interface ThreadDetails {
  entries: Entry[];
  state: ThreadState | null;
}

export interface AppState {
  status: ConnectionStatus;
  welcome: Welcome | null;
  projects: Project[];
  threads: Record<string, ThreadSummary>;
  harnesses: HarnessInfo[];
  usage: UsageWindow[];
  settings: JsonValue | null;
  /** Details for the threads whose conversation is open, kept in step with `entry`, `truncate` and `state`. */
  details: Record<string, ThreadDetails>;
  /** Thread ids whose conversation this client holds; re-fetched after a reconnect. */
  openThreads: string[];

  setStatus: (status: ConnectionStatus) => void;
  applyWelcome: (welcome: Welcome) => void;
  applyEvent: (event: Event) => void;
  setDetails: (id: string, detail: ThreadDetail) => void;
  dropDetails: (id: string) => void;
  openThread: (id: string) => void;
  closeThread: (id: string) => void;
}

function indexThreads(threads: ThreadSummary[]): Record<string, ThreadSummary> {
  const out: Record<string, ThreadSummary> = {};
  for (const thread of threads) out[thread.id] = thread;
  return out;
}

function detailsOf(details: Record<string, ThreadDetails>, id: string): ThreadDetails {
  return details[id] ?? { entries: [], state: null };
}

/**
 * Where one `entry` event lands. An index past the end means events were lost between the host and here, and
 * pushing would file the entry under the wrong number: report it so the caller re-fetches instead.
 */
export function placeEntry(
  entries: Entry[],
  index: number,
  entry: Entry,
): { entries: Entry[]; missed: boolean } {
  if (index > entries.length) return { entries, missed: true };
  const next = entries.slice();
  if (index === next.length) next.push(entry);
  else next[index] = entry;
  return { entries: next, missed: false };
}

export function createAppStore() {
  return create<AppState>()((set) => ({
    status: "connecting",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    details: {},
    openThreads: [],

    setStatus: (status) => set({ status }),

    applyWelcome: (welcome) =>
      set({
        welcome,
        projects: welcome.projects,
        threads: indexThreads(welcome.threads),
        harnesses: welcome.harnesses,
        usage: welcome.usage,
        settings: welcome.settings,
      }),

    applyEvent: (event) =>
      set((state) => {
        switch (event.type) {
          case "thread":
            return { threads: { ...state.threads, [event.thread.id]: event.thread } };
          case "threadRemoved": {
            const threads = { ...state.threads };
            delete threads[event.id];
            const details = { ...state.details };
            delete details[event.id];
            return {
              threads,
              details,
              openThreads: state.openThreads.filter((id) => id !== event.id),
            };
          }
          case "projects":
            return { projects: event.projects };
          case "harnesses":
            return { harnesses: event.harnesses };
          case "usage":
            return { usage: event.windows };
          case "settings":
            return { settings: event.settings };
          case "entry": {
            const current = detailsOf(state.details, event.threadId);
            const placed = placeEntry(current.entries, event.index, event.entry);
            if (placed.missed) return {};
            return {
              details: { ...state.details, [event.threadId]: { ...current, entries: placed.entries } },
            };
          }
          case "truncate": {
            const current = detailsOf(state.details, event.threadId);
            return {
              details: {
                ...state.details,
                [event.threadId]: { ...current, entries: current.entries.slice(0, event.len) },
              },
            };
          }
          case "state": {
            const current = detailsOf(state.details, event.threadId);
            return {
              details: { ...state.details, [event.threadId]: { ...current, state: event.state } },
            };
          }
          // Terminal bytes, file notifications and toasts do not belong to workspace state.
          case "terminal":
          case "terminalExit":
          case "filesChanged":
          case "notify":
            return {};
        }
      }),

    setDetails: (id, detail) =>
      set((state) => ({
        details: { ...state.details, [id]: { entries: detail.entries, state: detail.state } },
        threads: { ...state.threads, [detail.summary.id]: detail.summary },
      })),

    dropDetails: (id) =>
      set((state) => {
        const details = { ...state.details };
        delete details[id];
        return { details };
      }),

    openThread: (id) =>
      set((state) => ({
        openThreads: state.openThreads.includes(id) ? state.openThreads : [...state.openThreads, id],
      })),

    closeThread: (id) =>
      set((state) => ({ openThreads: state.openThreads.filter((open) => open !== id) })),
  }));
}

export const useAppStore = createAppStore();
