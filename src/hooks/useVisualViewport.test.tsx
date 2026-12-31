import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { useVisualViewport } from "./useVisualViewport";

type Listener = () => void;

function createViewport(height: number) {
  const listeners = new Map<string, Set<Listener>>();
  return {
    height,
    offsetTop: 0,
    scale: 1,
    addEventListener: (type: string, listener: Listener) => {
      const set = listeners.get(type) ?? new Set<Listener>();
      listeners.set(type, set);
      set.add(listener);
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    },
    emit: (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

function Probe({ enabled }: { enabled: boolean }) {
  const keyboardOpen = useVisualViewport(enabled);
  return <output data-keyboard={keyboardOpen ? "true" : "false"} />;
}

function setLayout(height: number) {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: height });
}

async function settle() {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

const saved = {
  visualViewport: Object.getOwnPropertyDescriptor(window, "visualViewport"),
  innerHeight: Object.getOwnPropertyDescriptor(window, "innerHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight"),
};

beforeEach(() => {
  saved.visualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
  saved.innerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  saved.clientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
});

afterEach(() => {
  cleanup();
  const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, descriptor);
  };
  restore(window, "visualViewport", saved.visualViewport);
  restore(window, "innerHeight", saved.innerHeight);
  restore(document.documentElement, "clientHeight", saved.clientHeight);
  document.body.replaceChildren();
});

it("only treats a layout shrink as the keyboard while an editable element has focus", async () => {
  const viewport = createViewport(800);
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  setLayout(800);
  render(<Probe enabled />);
  await settle();
  expect(document.querySelector("output")!.dataset.keyboard).toBe("false");

  // A narrow desktop or split-screen resize shrinks the whole layout with nothing editable focused.
  viewport.height = 500;
  setLayout(500);
  act(() => viewport.emit("resize"));
  await settle();
  expect(document.querySelector("output")!.dataset.keyboard).toBe("false");

  // A focused field as the layout shrinks is a soft keyboard: keep the taller baseline.
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  viewport.height = 350;
  setLayout(350);
  act(() => viewport.emit("resize"));
  await settle();
  expect(document.querySelector("output")!.dataset.keyboard).toBe("true");
});
