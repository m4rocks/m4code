import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { Composer } from "@/composer/Composer";
import { useComposerDraft } from "@/composer/composerDraft";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { SessionList } from "./SessionList";
import "@/ui/theme.css";

const thread = (id: string, position: number, more: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id, projectId: null, cwd: "/work/app", title: `Session ${id}`, harness: "claude", model: null, effort: null,
  permission: null, status: "idle", statusReason: null, createdAt: Date.now(), lastActivity: Date.now(),
  lastVisitedAt: Date.now(), snoozedUntil: null, pinnedAt: null, closedAt: null, position, parentId: null,
  side: false, worktree: null, tokens: 0, costUsd: null, context: null, native: false, ...more,
});

beforeEach(() => {
  useAppStore.setState({ projects: [], threads: { one: thread("one", 2), two: thread("two", 1) } });
});

afterEach(async () => {
  cleanup();
  // A drag goes on swallowing clicks for a moment after it ends, the next test's too.
  await new Promise((done) => setTimeout(done, 60));
  useAppStore.setState({ projects: [], threads: {} });
  useComposerDraft.setState({ pending: {}, dropTarget: null });
  localStorage.clear();
});

function mount(key: string) {
  const frame = document.createElement("div");
  Object.assign(frame.style, { display: "flex", width: "900px", height: "600px" });
  document.body.replaceChildren(frame);
  const list = document.createElement("div");
  Object.assign(list.style, { width: "300px", height: "600px", display: "flex", flexDirection: "column" });
  const box = document.createElement("div");
  box.dataset.composerKey = key;
  box.textContent = "message box";
  Object.assign(box.style, { width: "600px", height: "200px", alignSelf: "flex-end" });
  frame.append(list, box);
  render(<SessionList />, { container: list });
  return { box, row: (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)! };
}

/** Past the time a dropped session waits for the drag to let go of the page. */
const handedOver = () => new Promise((done) => setTimeout(done, 150));

const order = () => [...document.querySelectorAll("[data-session-id]")].map((row) => row.getAttribute("data-session-id"));

it("hands a row dropped on a message box to that box, and leaves the list as it was", async () => {
  const { box, row } = mount("new-session");
  await userEvent.dragAndDrop(row("one"), box, { steps: 12 });
  await expect.poll(() => useComposerDraft.getState().pending["new-session"]).toEqual([{ kind: "session", id: "one" }]);
  expect(order()).toEqual(["one", "two"]);
  expect(useComposerDraft.getState().dropTarget).toBeNull();
});

it("does not let a session be dropped on its own box", async () => {
  const { box, row } = mount("one");
  await userEvent.dragAndDrop(row("one"), box, { steps: 12 });
  await handedOver();
  expect(useComposerDraft.getState().pending).toEqual({});
});

it("drags a closed session in from its shelf", async () => {
  useAppStore.setState({ threads: { one: thread("one", 2), old: thread("old", 1, { closedAt: Date.now() }) } });
  const { box, row } = mount("one");
  await userEvent.click(document.querySelector<HTMLElement>('[aria-label="Shelves"] button')!);
  await expect.poll(() => row("old")?.getBoundingClientRect().height ?? 0).toBeGreaterThan(20);
  await new Promise((done) => setTimeout(done, 400));
  await userEvent.dragAndDrop(row("old"), box, { steps: 12 });
  await expect.poll(() => useComposerDraft.getState().pending.one).toEqual([{ kind: "session", id: "old" }]);
});

it("claims the Escape that drops a drag, so nothing else acts on it", async () => {
  const { box, row } = mount("new-session");
  const claimed: boolean[] = [];
  const listen = (event: KeyboardEvent) => void claimed.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  const at = (element: Element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { clientX: x + width / 2, clientY: y + height / 2, bubbles: true, isPrimary: true, button: 0, pointerId: 1 };
  };
  row("one").dispatchEvent(new PointerEvent("pointerdown", at(row("one"))));
  for (let step = 0; step < 3; step++) {
    document.dispatchEvent(new PointerEvent("pointermove", at(box)));
    await new Promise((done) => setTimeout(done, 30));
  }
  expect(useComposerDraft.getState().dropTarget).toBe("new-session");
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Escape}");
  window.removeEventListener("keydown", listen);
  // The first press cancels the drag; the next one is anybody's again.
  expect(claimed).toEqual([true, false]);
  expect(useComposerDraft.getState()).toMatchObject({ dropTarget: null, pending: {} });
});

it("leaves a drag across the title of a shelved row being renamed to select its text", async () => {
  useAppStore.setState({ threads: { one: thread("one", 2), old: thread("old", 1, { closedAt: Date.now() }) } });
  const { box, row } = mount("one");
  await userEvent.click(document.querySelector<HTMLElement>('[aria-label="Shelves"] button')!);
  await expect.poll(() => row("old")?.getBoundingClientRect().height ?? 0).toBeGreaterThan(20);
  await new Promise((done) => setTimeout(done, 400));
  await userEvent.click(row("old"), { button: "right" });
  await userEvent.click(await expect.poll(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("Rename"))).toBeTruthy().then(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("Rename"))!));
  const input = await expect.poll(() => document.querySelector<HTMLInputElement>('input[aria-label="Session title"]')).toBeTruthy().then(() => document.querySelector<HTMLInputElement>('input[aria-label="Session title"]')!);
  await userEvent.dragAndDrop(input, box, { steps: 12 });
  await handedOver();
  expect(useComposerDraft.getState().pending).toEqual({});
});

it("hands the session over once the drag no longer clears the caret", async () => {
  const { box, row } = mount("new-session");
  box.contentEditable = "true";
  const stop = useComposerDraft.subscribe(({ pending }) => {
    if (pending["new-session"]) getSelection()!.collapse(box.firstChild, 3);
  });
  await userEvent.dragAndDrop(row("one"), box, { steps: 12 });
  await expect.poll(() => useComposerDraft.getState().pending["new-session"]).toBeTruthy();
  await handedOver();
  stop();
  expect(getSelection()!.anchorNode).toBe(box.firstChild);
});

it("takes typing after the dropped session", async () => {
  const { box: place, row } = mount("unused");
  render(<QueryClientProvider client={new QueryClient()}><Composer threadId="two" /></QueryClientProvider>, { container: place });
  const box = screen.getByLabelText("Message the agent");
  await userEvent.dragAndDrop(row("one"), box, { steps: 12 });
  await expect.poll(() => box.textContent).toContain("Session one");
  // Past the time the drag's sensor keeps clearing the selection.
  await handedOver();
  await userEvent.keyboard("typed");
  await expect.poll(() => box.textContent?.trim()).toBe("Session one typed");
});
