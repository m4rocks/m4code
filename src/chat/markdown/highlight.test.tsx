import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

interface Fake {
  posted: { code: string; language: string }[];
  onmessage: (event: { data: unknown }) => void;
  onerror: () => void;
  terminated: boolean;
}
const workers = vi.hoisted(() => [] as Fake[]);

vi.mock("./highlight.worker?worker", () => ({
  default: class {
    posted: unknown[] = [];
    terminated = false;
    constructor() {
      workers.push(this as unknown as Fake);
    }
    postMessage(message: unknown) {
      this.posted.push(message);
    }
    terminate() {
      this.terminated = true;
    }
  },
}));

let highlight: typeof import("./highlight");
let ChatMarkdown: typeof import("./ChatMarkdown").ChatMarkdown;

beforeEach(async () => {
  workers.length = 0;
  vi.resetModules();
  highlight = await import("./highlight");
  ({ ChatMarkdown } = await import("./ChatMarkdown"));
  // The first import loads the whole renderer, which takes longer than the usual ten seconds on a busy machine.
}, 60_000);
afterEach(cleanup);

const ask = (code: string, signal = new AbortController().signal) => highlight.highlightCode(code, "ts", "dark", signal);
const answer = (html: string) => workers.at(-1)!.onmessage({ data: { html } });
const posted = () => workers.at(-1)!.posted.map((job) => job.code);

it("runs one block at a time and drops the ones outgrown while they waited", async () => {
  const first = ask("a");
  const outgrown = new AbortController();
  void ask("ab", outgrown.signal);
  const last = ask("abc");
  expect(posted()).toEqual(["a"]);
  outgrown.abort();
  answer("<a>");
  expect(await first).toBe("<a>");
  expect(posted()).toEqual(["a", "abc"]);
  answer("<abc>");
  expect(await last).toBe("<abc>");
  expect(workers).toHaveLength(1);
});

it("keeps an answer for the next time the block is drawn, whichever name its language goes by", async () => {
  const done = ask("a");
  expect(workers[0]!.posted[0]!.language).toBe("typescript");
  answer("<a>");
  await done;
  expect(highlight.getCachedHighlight("a", "typescript", "dark")).toBe("<a>");
  expect(highlight.getCachedHighlight("a", "ts", "light")).toBeNull();
});

it("goes on with a new worker when one breaks", async () => {
  const broken = ask("a");
  const next = ask("b");
  workers[0]!.onerror();
  await expect(broken).rejects.toThrow();
  expect(workers[0]!.terminated).toBe(true);
  expect(posted()).toEqual(["b"]);
  answer("<b>");
  expect(await next).toBe("<b>");
});

it("keeps streaming code highlighted while its next version is worked out, and never shows another block's", async () => {
  const fence = (code: string) => <ChatMarkdown text={"```ts\n" + code + "\n```"} streaming />;
  const view = render(fence("let a"));
  await act(async () => answer("<pre><b>let a</b></pre>"));
  expect(view.container.querySelector("b")?.textContent).toBe("let a");
  view.rerender(fence("let a = 1"));
  expect(view.container.querySelector("b")?.textContent).toBe("let a");
  view.rerender(fence("const z"));
  expect(view.container.querySelector("b")).toBeNull();
  expect(view.container.textContent).toContain("const z");
});

it("only animates reply words in the last growing block during streaming, leaving finalized blocks plain", () => {
  const view = render(<ChatMarkdown text={"First paragraph finalized.\n\nSecond"} streaming />);
  expect(view.container.querySelectorAll(".reply-word")).toHaveLength(0);
  view.rerender(<ChatMarkdown text={"First paragraph finalized.\n\nSecond block streaming now"} streaming />);
  const paragraphs = view.container.querySelectorAll("p");
  expect(paragraphs).toHaveLength(2);
  expect(paragraphs[0]!.querySelectorAll(".reply-word")).toHaveLength(0);
  expect(paragraphs[1]!.querySelectorAll(".reply-word").length).toBeGreaterThan(0);
});
