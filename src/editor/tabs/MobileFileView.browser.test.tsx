import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { MobileFileView } from "./MobileFileView";

/**
 * The read-only file viewer a phone gets instead of Monaco: plain numbered lines while the highlighter works, the
 * highlighted HTML once it answers, markdown rendered with its source a tap away, and a scroll to a named line.
 * Runs in Chromium because the scroll is real.
 */

const readFile = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/api", () => ({ api: { readFile } }));

const highlightCode = vi.hoisted(() => vi.fn());
vi.mock("@/chat/markdown/highlight", () => ({ getCachedHighlight: () => null, highlightCode }));

/** The shape Shiki's answer has: one `.line` span per line, which the viewer's counter numbers. */
function shikiHtml(code: string): string {
  return `<pre class="shiki"><code>${code
    .split("\n")
    .map((line) => `<span class="line">${line}</span>`)
    .join("\n")}</code></pre>`;
}

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

beforeEach(() => {
  readFile.mockReset();
  highlightCode.mockReset();
  highlightCode.mockImplementation((code: string) => Promise.resolve(shikiHtml(code)));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows plain numbered lines while highlighting, then the highlighted HTML", async () => {
  readFile.mockResolvedValue({ text: "one\ntwo\nthree", binary: false, size: 14 });
  let resolveHighlight!: (html: string) => void;
  highlightCode.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        resolveHighlight = resolve;
      }),
  );
  const { container } = render(<MobileFileView tab={{ kind: "file", path: "/repo/a.ts", hostId: "h" }} />);
  // Plain monospace with a number per line while the highlighter works.
  await waitFor(() => expect(container.querySelectorAll("[data-line]")).toHaveLength(3));
  await waitFor(() =>
    expect(highlightCode).toHaveBeenCalledWith("one\ntwo\nthree", "typescript", expect.anything(), expect.any(AbortSignal)),
  );
  // The highlighted HTML replaces it, still one line per row.
  await act(async () => {
    resolveHighlight(shikiHtml("one\ntwo\nthree"));
  });
  await waitFor(() => expect(container.querySelectorAll(".line")).toHaveLength(3));
  expect(container.querySelectorAll("[data-line]")).toHaveLength(0);
});

it("wraps long lines by default and scrolls them sideways when toggled", async () => {
  readFile.mockResolvedValue({ text: "one\ntwo", binary: false, size: 7 });
  // Never answers: the plain rows stay up.
  highlightCode.mockImplementation(() => new Promise<string>(() => {}));
  const { container } = render(<MobileFileView tab={{ kind: "file", path: "/repo/a.ts", hostId: "h" }} />);
  const toggle = await screen.findByRole("button", { name: "Wrap long lines" });
  await waitFor(() => expect(container.querySelector("[data-line='2']")).toBeTruthy());
  const text = () => container.querySelector("[data-line='1'] > span:last-child")?.className ?? "";
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(text()).toContain("whitespace-pre-wrap");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(text()).toContain("whitespace-pre");
});

it("renders markdown and toggles to its raw source", async () => {
  readFile.mockResolvedValue({ text: "# Title\n\nsome *text*", binary: false, size: 22 });
  render(<MobileFileView tab={{ kind: "file", path: "/repo/README.md", hostId: "h" }} />);
  expect(await screen.findByRole("heading", { name: "Title" })).toBeTruthy();
  expect(highlightCode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Raw markdown" }));
  expect(await screen.findByText("# Title")).toBeTruthy();
  // The raw source is code: it highlights like any other file.
  await waitFor(() => expect(highlightCode).toHaveBeenCalled());
});

it("shows the problem sentence for a file that cannot be read as text", async () => {
  readFile.mockResolvedValue({ text: null, binary: true, size: 999 });
  render(<MobileFileView tab={{ kind: "file", path: "/repo/logo.png", hostId: "h" }} />);
  expect(await screen.findByText(/binary/)).toBeTruthy();
});

it("scrolls smoothly to the line it was opened at", async () => {
  readFile.mockResolvedValue({ text: "one\ntwo\nthree", binary: false, size: 14 });
  const scrolled: Element[] = [];
  const spy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    scrolled.push(this);
  });
  const { container } = render(<MobileFileView tab={{ kind: "file", path: "/repo/a.ts", hostId: "h", line: 2 }} />);
  // Once on the plain rows, then again when the highlighted HTML replaces them.
  await waitFor(() => expect(scrolled.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(container.querySelectorAll(".line")).toHaveLength(3));
  const last = scrolled[scrolled.length - 1]!;
  expect(last.classList.contains("line")).toBe(true);
  expect(last.textContent).toBe("two");
  expect(spy).toHaveBeenCalledWith(expect.objectContaining({ block: "center", behavior: "smooth" }));
});
