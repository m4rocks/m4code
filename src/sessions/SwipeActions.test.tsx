import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import type { SessionThread } from "./sessionList.logic";
import { SwipeActions } from "./SwipeActions";

const thread: SessionThread = {
  id: "t1",
  projectId: null,
  cwd: "/work/app",
  title: "Session one",
  harness: "claude",
  status: "idle",
  createdAt: 1,
  lastActivity: 1,
  lastVisitedAt: null,
  snoozedUntil: null,
  pinnedAt: null,
  closedAt: null,
  parentId: null,
  side: false,
  worktree: null,
  position: null,
};

function lostCapture(pointerId: number): Event {
  const event = new Event("lostpointercapture", { bubbles: true });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

function transitionEnd(): Event {
  const event = new Event("transitionend", { bubbles: true });
  Object.defineProperty(event, "propertyName", { value: "transform" });
  return event;
}

function setup() {
  const view = render(
    <SwipeActions thread={thread} disabled={false}>
      <button type="button">Row</button>
    </SwipeActions>,
  );
  const content = view.container.querySelector<HTMLElement>("[data-swipe-content]")!;
  Object.assign(content, {
    setPointerCapture: (_id: number) => {},
    hasPointerCapture: (_id: number) => false,
    releasePointerCapture: (_id: number) => {},
  });
  return { content, child: view.getByRole("button", { name: "Row" }) };
}

afterEach(cleanup);

it("ignores lost pointer capture from a child so implicit capture handoff does not cancel the swipe", () => {
  const { content, child } = setup();
  fireEvent.pointerDown(content, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 0 });
  fireEvent.pointerMove(content, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 0 });
  expect(content.style.transform).toBe("translateX(40px)");

  act(() => {
    child.dispatchEvent(lostCapture(1));
  });
  expect(content.style.transform).toBe("translateX(40px)");

  act(() => {
    content.dispatchEvent(lostCapture(1));
  });
  expect(content.style.transform).toBe("");
});

it("eases back with a transition and clears it when the swipe settles or the next one starts", () => {
  const { content } = setup();
  fireEvent.pointerDown(content, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 0 });
  fireEvent.pointerMove(content, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 0 });
  fireEvent.pointerUp(content, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 0 });

  expect(content.style.transform).toBe("");
  expect(content.style.transition).toBe("transform 200ms ease-out");

  // Another swipe starts before the transition ends: it takes over without carrying the ease.
  fireEvent.pointerDown(content, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 0 });
  fireEvent.pointerMove(content, { pointerId: 2, pointerType: "touch", clientX: 130, clientY: 0 });
  expect(content.style.transition).toBe("");
  expect(content.style.transform).toBe("translateX(30px)");

  fireEvent.pointerUp(content, { pointerId: 2, pointerType: "touch", clientX: 130, clientY: 0 });
  expect(content.style.transition).toBe("transform 200ms ease-out");
  act(() => {
    content.dispatchEvent(transitionEnd());
  });
  expect(content.style.transition).toBe("");
  expect(content.style.transform).toBe("");
});
