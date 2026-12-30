import { parseAnswerMessage } from "./resolvedRequests";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { respondApproval, respondQuestion } from "../actions";
import { PendingRequestCard, SettledRequestCard } from "./PendingRequests";
import { settledApproval, settledQuestion, useResolvedRequests } from "./resolvedRequests";

vi.mock("../actions", () => ({ respondQuestion: vi.fn(), respondApproval: vi.fn() }));
afterEach(() => {
  cleanup();
  useResolvedRequests.setState({ byThread: {} });
  vi.mocked(respondApproval).mockClear();
  vi.mocked(respondQuestion).mockClear();
});

it("keeps unfocused shortcuts on the conversation's request when a child is also waiting", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null,
    options: [{ id: "yes", name: "Allow", kind: "allow_once" }] };
  render(<>
    <PendingRequestCard threadId="parent" requests={[permission]} />
    <PendingRequestCard threadId="child" requests={[{ ...permission, id: "c" }]} embedded />
  </>);
  fireEvent.keyDown(document.body, { key: "1" });
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith("parent", "p", "yes");
  vi.mocked(respondApproval).mockClear();
  fireEvent.keyDown(screen.getAllByRole("button", { name: /Allow/ })[1]!, { key: "1" });
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith("child", "c", "yes");
  vi.mocked(respondApproval).mockClear();
  // Esc from the page declines the conversation's request, before it can reach the turn and stop it.
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.body.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(vi.mocked(respondApproval).mock.calls.every(([thread]) => thread === "parent")).toBe(true);
  expect(respondApproval).toHaveBeenCalled();
});

it("submits a custom answer after editing it more than once", () => {
  render(<PendingRequestCard threadId="t" requests={[{
    id: "q", kind: "question", title: "Colour?", fields: [{
      title: "Colour?", field: "colour", kind: "Choice",
      options: [{ label: "Red", value: "red", description: null }],
      note: { field: "comment", value: "None of the above" },
    }],
  }]} />);
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "G" } });
  fireEvent.change(input, { target: { value: "Green" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
  expect(respondQuestion).toHaveBeenCalledWith("t", "q", { colour: "Green" });
});

it("keeps the own-answer field on a single choice card and submits it", () => {
  render(<PendingRequestCard threadId="t" requests={[{
    id: "q", kind: "question", title: "Colour?", fields: [{
      title: "Colour?", field: "colour", kind: "Choice",
      options: [{ label: "Red", value: "red", description: null }],
      note: { field: "comment", value: "None of the above" },
    }],
  }]} inline />);
  const input = screen.getByPlaceholderText("Or type your own answer");
  fireEvent.change(input, { target: { value: "Blue" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
  expect(respondQuestion).toHaveBeenCalledWith("t", "q", { colour: "Blue" });
});

it("keeps checked options alongside a custom multi-select answer", () => {
  render(<PendingRequestCard threadId="t" requests={[{
    id: "q", kind: "question", title: "Colours?", fields: [{
      title: "Colours?", field: "colours", kind: "MultiChoice",
      options: [{ label: "Red", value: "red", description: null }],
      note: { field: "comment", value: "None of the above" },
    }],
  }]} />);
  fireEvent.click(screen.getByRole("button", { name: /Red/ }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Green" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
  expect(respondQuestion).toHaveBeenCalledWith("t", "q", { colours: ["red"], comment: "Green" });
});

it("ignores its keys while a dialog or overlay is open over the chat", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null,
    options: [{ id: "yes", name: "Allow", kind: "allow_once" }] };
  const { unmount } = render(<>
    <div role="dialog" aria-modal="true" aria-label="Settings" />
    <PendingRequestCard threadId="t" requests={[permission]} />
  </>);
  vi.mocked(respondApproval).mockClear();
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();

  // The right column's overlay over the conversation guards the same keys.
  unmount();
  const overlay = render(<>
      <button type="button" data-slot="backdrop" data-state="open" aria-label="Close the side panel" />
      <PendingRequestCard threadId="t" requests={[permission]} />
    </>,
  );
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();

  // An open dropdown menu or select listbox also owns Escape and digit keys.
  overlay.unmount();
  const menu = render(<>
      <div role="menu" aria-label="Actions" />
      <PendingRequestCard threadId="t" requests={[permission]} />
    </>,
  );
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();

  menu.unmount();
  render(<>
      <div role="listbox" aria-label="Options" />
      <PendingRequestCard threadId="t" requests={[permission]} />
    </>,
  );
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();
});

it("asks again before a lasting permission, saying what it covers", () => {
  const always = "Always allow commands starting with git push in this project";
  render(<PendingRequestCard threadId="t" requests={[{ kind: "permission", id: "p", title: "Push?", tool: null, options: [
    { id: "once", name: "Allow once", kind: "allow_once" }, { id: "always", name: always, kind: "allow_always" }, { id: "no", name: "Deny", kind: "reject_once" },
  ] }]} />);
  vi.mocked(respondApproval).mockClear();
  fireEvent.keyDown(document.body, { key: "2" });
  expect(screen.getByText(`${always}?`)).toBeTruthy();
  // Neither the digits nor Esc answer for the user while it asks.
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Always allow…/ }));
  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith("t", "p", "always");
});

it("stands inline as its own timeline card, unclamped and without nested scrollboxes", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null,
    options: [{ id: "yes", name: "Allow", kind: "allow_once" }] };
  render(<PendingRequestCard threadId="t" requests={[permission]} inline />);
  const card = document.querySelector<HTMLElement>('[data-pending-request="chat"]')!;
  expect(card.tabIndex).toBe(-1);
  expect(card.className).toContain("rounded-xl");
  expect(card.className).toContain("bg-card");
  expect(card.className).not.toContain("max-h-");
  expect(card.querySelector('[data-slot="scroll-area"]')).toBeNull();
  // The keys still answer it from the page.
  fireEvent.keyDown(document.body, { key: "1" });
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith("t", "p", "yes");
});

it("keeps the docked card's clamps and scrollboxes when not inline", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null,
    options: [{ id: "yes", name: "Allow", kind: "allow_once" }] };
  render(<PendingRequestCard threadId="t" requests={[permission]} />);
  const card = document.querySelector<HTMLElement>('[data-pending-request="chat"]')!;
  expect(card.className).toContain("max-h-[45dvh]");
  expect(card.querySelector('[data-slot="scroll-area"]')).not.toBeNull();
});

it("shows a settled request where its card stood, and dismisses it", () => {
  useResolvedRequests.getState().settle("t", {
    id: "q", kind: "question", title: "Colour?", outcome: "answered", detail: "Red", afterEntry: 1,
  });
  const entry = useResolvedRequests.getState().byThread["t"]![0]!;
  render(<SettledRequestCard threadId="t" entry={entry} />);
  const card = document.querySelector<HTMLElement>('[data-settled-request="q"]')!;
  expect(card.textContent).toContain("Answered");
  expect(card.textContent).toContain("Colour?");
  expect(card.textContent).toContain("Red");
  // Nothing is laid out here, whatever height another file has given every element; the timeline's test sees it close.
  Object.defineProperty(card, "offsetHeight", { value: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(useResolvedRequests.getState().byThread["t"]).toEqual([]);
});

it("marks a declined request without a detail", () => {
  render(<SettledRequestCard threadId="t" entry={{
    id: "p", kind: "permission", title: "Run?", outcome: "declined", detail: null, afterEntry: 1,
  }} />);
  const card = document.querySelector<HTMLElement>('[data-settled-request="p"]')!;
  expect(card.textContent).toContain("Declined");
  expect(card.textContent).toContain("Run?");
});

it("takes a settled entry back out when the answer fails", () => {
  const rollback = useResolvedRequests.getState().settle("t", {
    id: "p", kind: "permission", title: "Run?", outcome: "allowed", detail: null, afterEntry: 1,
  });
  expect(useResolvedRequests.getState().byThread["t"]).toHaveLength(1);
  rollback();
  expect(useResolvedRequests.getState().byThread["t"]).toEqual([]);
});

it("describes what a question was answered with", () => {
  const question = { id: "q", kind: "question" as const, title: "Colour?", fields: [{
    title: "Colour?", field: "colour", kind: "Choice" as const,
    options: [{ label: "Red", value: "red", description: null }],
    note: { field: "comment", value: "None of the above" },
  }] };
  expect(settledQuestion(question, { colour: "red" })).toMatchObject({ outcome: "answered", detail: "Red" });
  expect(settledQuestion(question, { colour: "Green" })).toMatchObject({ outcome: "answered", detail: "Green" });
  expect(settledQuestion(question, { comment: "Green" })).toMatchObject({ outcome: "answered", detail: "Green" });
  expect(settledQuestion(question, null)).toMatchObject({ outcome: "declined", detail: null });
});

it("describes what a permission was answered with", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null, options: [
    { id: "yes", name: "Allow once", kind: "allow_once" },
    { id: "always", name: "Always allow git status", kind: "allow_always" },
    { id: "no", name: "Deny", kind: "reject_once" },
  ] };
  expect(settledApproval(permission, "yes")).toMatchObject({ outcome: "allowed", detail: null });
  expect(settledApproval(permission, "always")).toMatchObject({ outcome: "allowed", detail: "Always allow git status" });
  expect(settledApproval(permission, "no")).toMatchObject({ outcome: "declined", detail: null });
  expect(settledApproval(permission, null)).toMatchObject({ outcome: "declined", detail: null });
});

it("reads the question and answer back from an answer message, and nothing from other text", () => {
  expect(parseAnswerMessage("> Colour?\n>\n> Pick one.\n\nRed, Blue")).toEqual({ title: "Colour?\n\nPick one.", detail: "Red, Blue" });
  for (const other of ["Red", "> Colour?", "> Colour?\nRed", "> Colour?\n\n", ""]) expect(parseAnswerMessage(other)).toBeNull();
});


it("hides a secret while it is typed, and never shows or stores it once answered", () => {
  const request = { id: "s", kind: "question" as const, title: "Password needed", fields: [{
    title: "To install Docker", field: "answer", kind: { Secret: { command: "sudo sh -c 'curl x | sh'", folder: "/work/app", admin: true } }, options: [], note: null,
  }] };
  render(<PendingRequestCard threadId="t" requests={[request]} />);
  expect(screen.getByText("To install Docker")).toBeTruthy();
  // The whole command, since the password is also the permission to run it.
  expect(screen.getByText("sudo sh -c 'curl x | sh'")).toBeTruthy();
  expect(screen.getByText("In /work/app")).toBeTruthy();
  const input = screen.getByLabelText<HTMLInputElement>("Password needed");
  expect(input.type).toBe("password");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Submit/ }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  expect(input.type).toBe("text");
  fireEvent.click(screen.getByRole("button", { name: "Hide" }));
  // Spaces can be a password, and are sent as typed.
  fireEvent.change(input, { target: { value: "  " } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Submit/ }).disabled).toBe(false);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(respondQuestion).toHaveBeenCalledExactlyOnceWith("t", "s", { answer: "  " });

  const settled = settledQuestion(request, { answer: "hunter2" })!;
  expect(settled.detail).toBeNull();
  const { container } = render(<SettledRequestCard threadId="t" entry={settled} />);
  expect(container.textContent).toBe("Password enteredsudo sh -c 'curl x | sh'");
  useResolvedRequests.getState().settle("t", settled);
  expect(sessionStorage.getItem("m4code.settledRequests")).not.toContain("hunter2");
});

it("starts the next secret hidden after the last one was shown", () => {
  const secret = (id: string) => ({ id, kind: "question" as const, title: "password", fields: [{
    title: "To log in", field: "answer", kind: { Secret: { command: "ls", folder: "/", admin: false } }, options: [], note: null,
  }] });
  const { rerender } = render(<PendingRequestCard threadId="t" requests={[secret("one")]} />);
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  rerender(<PendingRequestCard threadId="t" requests={[secret("two")]} />);
  expect(screen.getByLabelText<HTMLInputElement>("password").type).toBe("password");
});
