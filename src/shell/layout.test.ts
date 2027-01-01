import { afterEach, expect, it } from "vite-plus/test";

import { CHAT_MIN_WIDTH, RAIL_EXPAND_HYSTERESIS, loadSizes, loadWidth, saveSizes, saveWidth, splitRailAction } from "./layout";

function storageEvent(key: string): Event {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key });
  return event;
}

afterEach(() => {
  localStorage.clear();
});

it("writes widths and sizes at once and reloads after another window changes them", () => {
  saveWidth("left", 300);
  expect(JSON.parse(localStorage.getItem("m4code.shell.widths")!)).toEqual({ left: 300 });
  expect(loadWidth("left")).toBe(300);

  saveSizes("rows", { content: 70, terminal: 30 });
  expect(JSON.parse(localStorage.getItem("m4code.shell.sizes")!)).toEqual({ rows: { content: 70, terminal: 30 } });
  expect(loadSizes("rows")).toEqual({ content: 70, terminal: 30 });

  localStorage.setItem("m4code.shell.widths", JSON.stringify({ left: 350 }));
  window.dispatchEvent(storageEvent("m4code.shell.widths"));
  expect(loadWidth("left")).toBe(350);

  localStorage.setItem("m4code.shell.sizes", JSON.stringify({ rows: { content: 50, terminal: 50 } }));
  window.dispatchEvent(storageEvent("m4code.shell.sizes"));
  expect(loadSizes("rows")).toEqual({ content: 50, terminal: 50 });
});

function railInput(overrides: Partial<Parameters<typeof splitRailAction>[0]>) {
  return {
    mainWidth: 600,
    splitWidth: 400,
    railShown: false,
    leftWidth: 268,
    ...overrides,
  };
}

it("folds the session list when the conversation reaches its minimum beside a split pane", () => {
  expect(splitRailAction(railInput({ mainWidth: CHAT_MIN_WIDTH }))).toBe("collapse");
  expect(splitRailAction(railInput({ mainWidth: CHAT_MIN_WIDTH + 0.5 }))).toBe("collapse");
  expect(splitRailAction(railInput({ mainWidth: CHAT_MIN_WIDTH + 1 }))).toBe(null);
});

it("reopens the session list once the full list still leaves the conversation room", () => {
  // With the rail shown, the row is 156px wider; the panes keep their shares, so scaling back shrinks the chat.
  const roomy = railInput({ mainWidth: 700, splitWidth: 467, railShown: true });
  expect(splitRailAction(roomy)).toBe("expand");
  const tight = railInput({ mainWidth: CHAT_MIN_WIDTH, splitWidth: 627, railShown: true });
  const fullMain = CHAT_MIN_WIDTH * ((CHAT_MIN_WIDTH + 627 - (268 - 112)) / (CHAT_MIN_WIDTH + 627));
  expect(fullMain).toBeLessThan(CHAT_MIN_WIDTH + RAIL_EXPAND_HYSTERESIS);
  expect(splitRailAction(tight)).toBe("collapse");
  expect(splitRailAction(railInput({ mainWidth: 550, splitWidth: 450, railShown: true }))).toBe("expand");
  expect(splitRailAction(railInput({ mainWidth: 549, splitWidth: 450, railShown: true }))).toBe("collapse");
});

it("does nothing without a wider full session list to return to", () => {
  expect(splitRailAction(railInput({ mainWidth: CHAT_MIN_WIDTH, leftWidth: 112 }))).toBe(null);
  expect(splitRailAction(railInput({ mainWidth: 0, splitWidth: 0 }))).toBe(null);
});
