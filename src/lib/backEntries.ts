import { useEffect, useRef } from "react";

/**
 * Lets a back gesture (or Android's back key) close what is open over the page: each open sheet holds one entry in the
 * browser's history, and going back past it closes the sheet instead of leaving the page under it. The entries that
 * pages keep for themselves (`useMobileNavigation`, Settings) are pushed through `pushHistoryEntry`, so the two never
 * leave each other's behind.
 */

interface Sheet {
  id: string;
  close: () => void;
}

/** The open sheets, newest last. */
const sheets: Sheet[] = [];
/** How many coming `popstate` events are this module's own `history.back()` calls. */
let ownPops = 0;
/** A sheet just closed whose entry is about to go, unless something else opens in the same moment and takes it over. */
let leaving: { id: string; timer: number } | null = null;

type HistoryState = Record<string, unknown> & { m4codeSheet?: string };

function readState(): HistoryState {
  const state: unknown = window.history.state;
  return state !== null && typeof state === "object" ? { ...(state as HistoryState) } : {};
}

function goBack(): void {
  ownPops += 1;
  window.history.back();
}

/** Adds an entry that carries `patch` over the current one's state. */
export function pushHistoryEntry(patch: Record<string, unknown>): void {
  try {
    const { m4codeSheet, ...rest } = readState();
    const state = { ...rest, ...patch };
    if (leaving !== null && leaving.id === m4codeSheet) {
      window.clearTimeout(leaving.timer);
      leaving = null;
      window.history.replaceState(state, "");
      return;
    }
    window.history.pushState(state, "");
  } catch {
    // Restricted history environment.
  }
}

function dropEntry(id: string): void {
  // Buried under a newer entry, it is skipped when the user gets back to it (see `onPopState`).
  if (readState().m4codeSheet !== id) return;
  const timer = window.setTimeout(() => {
    leaving = null;
    if (readState().m4codeSheet === id) goBack();
  });
  leaving = { id, timer };
}

function onPopState(event: PopStateEvent): void {
  const here = readState().m4codeSheet;
  if (ownPops > 0) {
    ownPops -= 1;
    event.stopImmediatePropagation();
  } else {
    const top = sheets.at(-1);
    if (top !== undefined && top.id !== here) {
      event.stopImmediatePropagation();
      sheets.pop();
      top.close();
    }
  }
  // An entry whose sheet has since closed: going on past it is what the user meant.
  if (here !== undefined && !sheets.some((sheet) => sheet.id === here)) goBack();
}

// Capturing, so it hears a `popstate` before the pages do and can keep one that was a sheet's.
if (typeof window !== "undefined") window.addEventListener("popstate", onPopState, true);

/** While `open`, going back calls `close` instead of leaving the page. */
export function useBackCloses(open: boolean, close: () => void): void {
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const sheet: Sheet = { id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`, close: () => closeRef.current() };
    pushHistoryEntry({ m4codeSheet: sheet.id });
    sheets.push(sheet);
    return () => {
      const index = sheets.indexOf(sheet);
      // Gone already when a back gesture closed it, and its entry with it.
      if (index === -1) return;
      sheets.splice(index, 1);
      dropEntry(sheet.id);
    };
  }, [open]);
}
