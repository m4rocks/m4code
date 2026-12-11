import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_EXPAND,
  expandReducer,
  isExpanded,
  reportKey,
  runKey,
  thoughtKey,
  toolKey,
  type ExpandState,
} from "./expand.logic";

/**
 * The collapsed/expanded reducer behind every step of a conversation: a thought, a tool call, a folded run. The
 * point of the two sets is that Ctrl+O can open everything without forgetting what the reader closed by hand.
 */

const apply = (state: ExpandState, ...actions: Parameters<typeof expandReducer>[1][]) =>
  actions.reduce(expandReducer, state);

describe("expandReducer", () => {
  it("opens and closes a step by hand", () => {
    let state = expandReducer(INITIAL_EXPAND, { type: "toggle", key: thoughtKey(3) });
    expect(isExpanded(state, thoughtKey(3))).toBe(true);

    state = expandReducer(state, { type: "toggle", key: thoughtKey(3) });
    expect(isExpanded(state, thoughtKey(3))).toBe(false);
    expect(state.expanded).toEqual([]);
  });

  it("starts closed, with no key open", () => {
    expect(isExpanded(INITIAL_EXPAND, toolKey("call-1"))).toBe(false);
    expect(isExpanded(INITIAL_EXPAND, runKey(0))).toBe(false);
    expect(isExpanded(INITIAL_EXPAND, reportKey(2))).toBe(false);
  });

  it("opens everything when detail turns on, and remembers the keys closed by hand", () => {
    let state = expandReducer(INITIAL_EXPAND, { type: "detail", value: true });
    expect(isExpanded(state, toolKey("a"))).toBe(true);

    state = expandReducer(state, { type: "toggle", key: toolKey("a") });
    expect(isExpanded(state, toolKey("a"))).toBe(false);
    expect(isExpanded(state, toolKey("b"))).toBe(true);
    expect(state.collapsed).toEqual([toolKey("a")]);
    expect(state.expanded).toEqual([]);
  });

  it("keeps the steps opened by hand when detail goes off again", () => {
    const state = apply(
      INITIAL_EXPAND,
      { type: "toggle", key: thoughtKey(1) },
      { type: "detail", value: true },
      { type: "toggle", key: thoughtKey(1) },
      { type: "detail", value: false },
    );
    // Opened by hand, then closed while detail was on: the by-hand set still says open, so detail off shows it open.
    expect(isExpanded(state, thoughtKey(1))).toBe(true);
    expect(state.expanded).toEqual([thoughtKey(1)]);
    expect(state.collapsed).toEqual([thoughtKey(1)]);
  });

  it("leaves untouched steps closed once detail goes off", () => {
    const state = apply(
      INITIAL_EXPAND,
      { type: "detail", value: true },
      { type: "detail", value: false },
    );
    expect(isExpanded(state, runKey(4))).toBe(false);
  });

  it("treats open as a no-op while everything is open", () => {
    const state = apply(
      INITIAL_EXPAND,
      { type: "detail", value: true },
      { type: "toggle", key: toolKey("a") },
      { type: "open", key: toolKey("a") },
    );
    expect(isExpanded(state, toolKey("a"))).toBe(true);
  });

  it("opens a step by name without closing its neighbours", () => {
    const state = apply(
      INITIAL_EXPAND,
      { type: "open", key: toolKey("a") },
      { type: "open", key: toolKey("b") },
    );
    expect(state.expanded).toEqual([toolKey("a"), toolKey("b")]);
  });

  it("resets to nothing open", () => {
    const state = apply(
      INITIAL_EXPAND,
      { type: "toggle", key: thoughtKey(0) },
      { type: "detail", value: true },
      { type: "reset" },
    );
    expect(state).toEqual(INITIAL_EXPAND);
  });

  it("always shows a one-step run", () => {
    expect(isExpanded(INITIAL_EXPAND, runKey(2), true)).toBe(true);
  });
});
