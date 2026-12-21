import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { respondApproval, respondQuestion } from "../actions";
import { PendingRequestCard } from "./PendingRequests";

vi.mock("../actions", () => ({ respondQuestion: vi.fn(), respondApproval: vi.fn() }));
afterEach(cleanup);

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
  render(<>
      <button type="button" data-slot="backdrop" data-state="open" aria-label="Close the side panel" />
      <PendingRequestCard threadId="t" requests={[permission]} />
    </>,
  );
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(respondApproval).not.toHaveBeenCalled();
});
