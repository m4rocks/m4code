import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { respondApproval, respondQuestion } from "../actions";
import { PendingRequestCard } from "./PendingRequests";

vi.mock("../actions", () => ({ respondQuestion: vi.fn(), respondApproval: vi.fn() }));
afterEach(cleanup);

it("routes shortcuts only to the focused request when a child and parent are waiting", () => {
  const permission = { kind: "permission" as const, id: "p", title: "Run?", tool: null,
    options: [{ id: "yes", name: "Allow", kind: "allow_once" }] };
  render(<>
    <PendingRequestCard threadId="parent" requests={[permission]} />
    <PendingRequestCard threadId="child" requests={[{ ...permission, id: "c" }]} embedded />
  </>);
  fireEvent.keyDown(document.body, { key: "1" });
  expect(respondApproval).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getAllByRole("button", { name: /Allow/ })[1]!, { key: "1" });
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith("child", "c", "yes");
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
