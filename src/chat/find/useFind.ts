import { create } from "zustand";

import { clampIndex, stepIndex } from "@/composer/composer.logic";

/**
 * Find in session, shared between the right sidebar's row, the bar over the conversation and the timeline that
 * scrolls: the bar and the row open it, the timeline counts the matches it can see, and `cursor` is which one to
 * bring into view.
 */
interface FindState {
  open: boolean;
  query: string;
  /** Which match the timeline should scroll to, from zero. */
  cursor: number;
  /** How many matches the timeline found, for the bar's counter. */
  count: number;

  openFind: () => void;
  close: () => void;
  setQuery: (query: string) => void;
  step: (delta: number) => void;
  setCount: (count: number) => void;
}

export const useFind = create<FindState>((set) => ({
  open: false,
  query: "",
  cursor: 0,
  count: 0,

  openFind: () => set({ open: true }),
  close: () => set({ open: false, query: "", cursor: 0, count: 0 }),
  setQuery: (query) => set({ query, cursor: 0 }),
  step: (delta) => set((state) => ({ cursor: stepIndex(state.cursor, delta, state.count) })),
  setCount: (count) => set((state) => ({ count, cursor: clampIndex(state.cursor, count) })),
}));
