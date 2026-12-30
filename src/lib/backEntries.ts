import { createContext, useContext, useEffect, useRef } from "react";

/**
 * A back gesture dismisses one layer, from the top down. Settings keeps restorable pages between these layers,
 * so only a pop leaving a layer that is still open belongs to it.
 */
interface Sheet {
  id: string;
  position: number;
  close: () => void;
}

/** The open sheets, newest last. */
const sheets: Sheet[] = [];
// popstate reports the destination. Remember where we were so Forward never dismisses the layer underneath.
let position = 0;
let lastPosition = 0;
/** How many coming `popstate` events are this module's own `history.back()` calls. */
let ownPops = 0;
/** A sheet just closed whose entry is about to go, unless something else opens in the same moment and takes it over. */
let leaving: { id: string; timer: number } | null = null;

/** Unlike a transient layer, the conversation can be revisited with Forward. */
export const THREAD_ENTRY = "thread";

type HistoryState = Record<string, unknown> & { m4codeSheet?: string; m4codePosition?: number };

function readState(): HistoryState {
  const state: unknown = window.history.state;
  return state !== null && typeof state === "object" ? { ...(state as HistoryState) } : {};
}

function goBack(): void {
  ownPops += 1;
  window.history.back();
}

/** Adds an entry that carries `patch` over the current one's state. */
export function pushHistoryEntry(patch: HistoryState): void {
  try {
    const { m4codeSheet, ...rest } = readState();
    const state = { ...rest, ...patch, m4codePosition: rest.m4codePosition ?? 0 };
    const replace = leaving !== null && leaving.id === m4codeSheet;
    if (leaving) window.clearTimeout(leaving.timer);
    leaving = null;
    if (replace) {
      window.history.replaceState(state, "");
    } else {
      state.m4codePosition += 1;
      window.history.pushState(state, "");
      lastPosition = state.m4codePosition;
    }
    position = state.m4codePosition;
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
  const { m4codeSheet: here, m4codePosition = 0 } = readState();
  const forward = m4codePosition > position;
  position = m4codePosition;
  if (ownPops > 0) {
    ownPops -= 1;
    event.stopImmediatePropagation();
  } else if (!forward) {
    const top = sheets.at(-1);
    if (top !== undefined && top.position > position) {
      event.stopImmediatePropagation();
      sheets.pop();
      top.close();
    }
  }
  // An entry whose sheet has since closed: going on past it is what the user meant.
  if (here !== undefined && !(forward && here === THREAD_ENTRY) && !sheets.some((sheet) => sheet.id === here)) {
    if (forward && position < lastPosition) window.history.forward();
    else goBack();
  }
}

// Capturing, so it hears a `popstate` before the pages do and can keep one that was a sheet's.
if (typeof window !== "undefined") window.addEventListener("popstate", onPopState, true);

/** Register outer layers before the effects of their contents, even when both open on the same render. */
export function registerBackStep(close: () => void, id: string = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`): () => void {
  const state = readState();
  if (state.m4codeSheet !== id || leaving?.id === id) pushHistoryEntry({ m4codeSheet: id });
  else position = state.m4codePosition ?? 0;
  const sheet = { id, close, position };
  sheets.push(sheet);
  return () => {
    const index = sheets.indexOf(sheet);
    // Gone already when a back gesture closed it, and its entry with it.
    if (index === -1) return;
    sheets.splice(index, 1);
    dropEntry(sheet.id);
  };
}

/** Mounted pages hidden behind the sessions list keep their UI state but hold no Back steps. */
export const BackStepsEnabled = createContext(true);

/** Mirror a drilldown's depth, keeping its existing entries as the user descends or retraces a path. */
export function useBackSteps(depth: number, back: () => void): void {
  const enabled = useContext(BackStepsEnabled);
  const steps = useRef<(() => void)[]>([]);
  const backRef = useRef(back);
  useEffect(() => {
    backRef.current = back;
    const stack = steps.current;
    const count = enabled ? depth : 0;
    while (stack.length > count) stack.pop()?.();
    while (stack.length < count) stack.push(registerBackStep(() => backRef.current()));
  }, [enabled, depth, back]);
  useEffect(() => {
    const stack = steps.current;
    return () => {
      while (stack.length) stack.pop()?.();
    };
  }, []);
}

/** While `open`, going back calls `close` instead of leaving the page. */
export function useBackCloses(open: boolean, close: () => void): void {
  useBackSteps(open ? 1 : 0, close);
}
