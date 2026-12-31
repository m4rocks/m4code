import { afterEach, expect, it } from "vite-plus/test";

import { loadSizes, loadWidth, saveSizes, saveWidth } from "./layout";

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
