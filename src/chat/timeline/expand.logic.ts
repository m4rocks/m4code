/**
 * What is open in the conversation, and what Ctrl+O changes about it.
 *
 * The old app kept two sets and a `detail` flag: normally a step is closed unless its key is in `expanded`; while
 * Ctrl+O (`detail`) is on every step is open *except* the keys in `collapsed`, so flipping straight from "nothing
 * open" to "everything open" does not lose the steps the reader had opened by hand. Toggling a step writes to the
 * set the current mode reads, which is why the same click means "open" in one mode and "close" in the other.
 */

export interface ExpandState {
  /** Ctrl+O: everything open unless it was closed by hand. */
  detail: boolean;
  /** Keys opened by hand while `detail` is off. */
  expanded: string[];
  /** Keys closed by hand while `detail` is on. */
  collapsed: string[];
}

export const INITIAL_EXPAND: ExpandState = { detail: false, expanded: [], collapsed: [] };

export type ExpandAction =
  | { type: "toggle"; key: string }
  | { type: "open"; key: string }
  | { type: "detail"; value: boolean }
  | { type: "reset" };

/** The keys the old app used, so a step keeps its state as entries stream in. */
export function thoughtKey(index: number): string {
  return `thought:${index}`;
}

export function toolKey(id: string): string {
  return `tool:${id}`;
}

export function runKey(start: number): string {
  return `run:${start}`;
}

export function reportKey(index: number): string {
  return `report:${index}`;
}

function without(keys: string[], key: string): string[] {
  return keys.filter((candidate) => candidate !== key);
}

function toggleIn(keys: string[], key: string): string[] {
  return keys.includes(key) ? without(keys, key) : [...keys, key];
}

export function expandReducer(state: ExpandState, action: ExpandAction): ExpandState {
  switch (action.type) {
    case "reset":
      return INITIAL_EXPAND;
    case "detail":
      return action.value === state.detail ? state : { ...state, detail: action.value };
    case "open": {
      // Opening while everything is already open means "not closed by hand"; closing always lands in `expanded`
      // only when it was open by hand, so an untouched step stays closed once detail is off.
      if (state.detail) return { ...state, collapsed: without(state.collapsed, action.key) };
      return state.expanded.includes(action.key)
        ? state
        : { ...state, expanded: [...state.expanded, action.key] };
    }
    case "toggle": {
      if (state.detail) return { ...state, collapsed: toggleIn(state.collapsed, action.key) };
      return { ...state, expanded: toggleIn(state.expanded, action.key) };
    }
  }
}

/** Whether `key` is open under the current mode. A single-step run is always open; pass `alwaysOpen` for those. */
export function isExpanded(state: ExpandState, key: string, alwaysOpen = false): boolean {
  if (alwaysOpen) return true;
  return state.detail ? !state.collapsed.includes(key) : state.expanded.includes(key);
}
