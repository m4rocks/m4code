import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { respondQuestion } from "../actions";
import { PendingRequestCard } from "./PendingRequests";

vi.mock("../actions", () => ({ respondQuestion: vi.fn() }));
afterEach(cleanup);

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
