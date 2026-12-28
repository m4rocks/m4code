import "@fontsource-variable/geist";
import "@/ui/theme.css";

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { ComponentGraph } from "./ComponentGraph";
import type { Level, LevelNode } from "./components";

/**
 * The graph is drawn in a real browser because the cutoff is a layout fact: a name wider than its box is ellipsized
 * by CSS, which no DOM-less test can see. The real font is loaded, as main.tsx loads it — a fallback font measures
 * differently and once hid a clipping bug from these tests.
 */

beforeAll(async () => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // Include a lazily-loaded subset (cyrillic), which the app only fetches when a name needs it.
  await document.fonts.load('600 20px "Geist Variable"', " Компоненты Café ");
  await document.fonts.ready;
});

afterEach(() => {
  cleanup();
});

const node = (key: string, name: string): LevelNode => ({
  key, index: 0, name, purpose: "What it is responsible for.", files: ["a.ts"], ghost: false,
});

function renderGraph(nodes: LevelNode[]) {
  const frame = document.createElement("div");
  Object.assign(frame.style, { width: "900px", height: "600px" });
  document.body.replaceChildren(frame);
  const level: Level = { nodes, links: [] };
  return render(
    <ComponentGraph level={level} files={() => 3} opens={() => false} selected={null} find=""
      onOpen={() => {}} onInspect={() => {}} />,
    { container: frame },
  );
}

/**
 * The text's natural height at the span's width, with no height constraint and no clamp. The span itself cannot be
 * trusted for this: with overflow:hidden it shrinks as a flex item when its box is too short, reading back the
 * squeezed height and hiding the clip.
 */
function naturalHeight(span: HTMLElement, text: string): number {
  const probe = document.createElement("div");
  const style = getComputedStyle(span);
  probe.style.cssText = `position:absolute;visibility:hidden;left:-9999px;top:0;width:${span.clientWidth}px;` +
    `font:${style.font};letter-spacing:${style.letterSpacing};line-height:${style.lineHeight};overflow-wrap:anywhere;`;
  probe.textContent = text;
  document.body.appendChild(probe);
  const height = probe.offsetHeight;
  probe.remove();
  return height;
}

describe("ComponentGraph box names", () => {
  it("shows a long component name in full instead of cutting it off", async () => {
    renderGraph([node("a", "Session management and persistence"), node("b", "Chat")]);
    const box = await screen.findByRole("button", { name: "Open Session management and persistence" });
    const name = screen.getByText("Session management and persistence");

    // A cut-off name overflows its box horizontally; a shown one wraps inside it.
    await waitFor(() => expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1));
    // The box grows for the wrapped name, and the short name keeps the plain box.
    const short = screen.getByRole("button", { name: "Open Chat" });
    expect(box.offsetHeight).toBeGreaterThan(short.offsetHeight);
  });

  it("keeps a short name on one line in the plain box", async () => {
    renderGraph([node("a", "Chat"), node("b", "Host")]);
    const box = await screen.findByRole("button", { name: "Open Chat" });
    const name = screen.getByText("Chat");
    await waitFor(() => expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1));
    expect(name.offsetHeight).toBeLessThan(box.offsetHeight);
  });

  it("breaks a single word too wide for the box instead of cutting it off", async () => {
    const long = "Supercalifragilisticexpialidocious";
    renderGraph([node("a", long), node("b", "Chat")]);
    const box = await screen.findByRole("button", { name: "Open " + long });
    const name = screen.getByText(long);
    await waitFor(() => expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1));
    expect(box.offsetHeight).toBeGreaterThan(screen.getByRole("button", { name: "Open Chat" }).offsetHeight);
  });

  it("stops growing at three lines and keeps the full name in the tooltip", async () => {
    const long = "A component name that keeps going well past three whole lines of text in the box";
    renderGraph([node("a", long), node("b", "Chat")]);
    const box = await screen.findByRole("button", { name: "Open " + long });
    const name = screen.getByText(long);
    const short = screen.getByRole("button", { name: "Open Chat" });

    await waitFor(() => expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1));
    // The base box plus at most two wrapped lines, however tall a line actually is.
    const grown = box.offsetHeight - short.offsetHeight;
    const oneLine = screen.getByText("Chat").offsetHeight;
    expect(grown).toBeGreaterThan(0);
    expect(grown).toBeLessThanOrEqual(2 * oneLine);
    // The ellipsized tail still reads in full on hover.
    expect(box.title).toContain(long);
  });

  it("fits realistic names — punctuation, lengths and scripts — inside their boxes", async () => {
    const names = [
      "x",
      "Session management and persistence",
      "Host Server (JSON-RPC over WebSocket)",
      "file-system/watcher",
      "error-handling_middleware",
      // Hyphenated names break at the hyphens first, which a word-wrap simulation miscounts.
      "workspace-connection-management",
      "session-persistence-manager",
      "ui-internationalizationservice",
      "session-management-and-persistence-layer",
      "Café naïve — résumé",
      "C++ & C# tooling (.NET)",
      "The \"quoted\" component's name",
      "Component 📦 with emoji 🚀 inside",
      "用户界面组件管理器配置模块数据持久化层",
      "用户界面组件管理器配置模块数据持久化层网络协议栈",
      "コンポーネント名が長い場合の表示",
      "مكونات واجهة المستخدم",
      "UI المكونات (v2) — النهائي",
      "Компоненты пользовательского интерфейса",
      "Supercalifragilisticexpialidocious",
      "A very long component name that keeps going well past three whole lines of text",
    ];
    renderGraph(names.map((name, i) => node("n" + i, name)));
    for (const name of names) {
      const box = await screen.findByRole("button", { name: "Open " + name });
      const span = screen.getByText(name);
      // No horizontal cutoff, and the name and the files line stay inside the box vertically.
      await waitFor(() => expect(span.scrollWidth, name).toBeLessThanOrEqual(span.clientWidth + 1));
      const boxRect = box.getBoundingClientRect();
      expect(span.getBoundingClientRect().top, name).toBeGreaterThanOrEqual(boxRect.top - 1);
      expect(box.lastElementChild!.getBoundingClientRect().bottom, name).toBeLessThanOrEqual(boxRect.bottom + 1);
      // The span is allotted its natural height, capped at the three-line clamp — not a squeezed one.
      const oneLine = naturalHeight(span, "x");
      const natural = naturalHeight(span, name);
      expect(span.clientHeight, name).toBeGreaterThanOrEqual(Math.min(natural, 3 * oneLine) - 1);
    }
  });
});
