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

export type ExpandAction = { type: "toggle"; key: string } | { type: "detail" };

export function expandReducer(state: ExpandState, action: ExpandAction): ExpandState {
  if (action.type === "detail") return { ...state, detail: !state.detail };
  const set = state.detail ? "collapsed" : "expanded";
  const keys = state[set];
  return { ...state, [set]: keys.includes(action.key) ? keys.filter((key) => key !== action.key) : [...keys, action.key] };
}

/** Whether `key` is open under the current mode. */
export function isExpanded(state: ExpandState, key: string): boolean {
  return state.detail ? !state.collapsed.includes(key) : state.expanded.includes(key);
}
