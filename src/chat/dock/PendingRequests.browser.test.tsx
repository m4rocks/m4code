import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { respondApproval, respondQuestion } from "../actions";
import { PendingRequestCard } from "./PendingRequests";
import "@/ui/theme.css";

vi.mock("../actions", () => ({ respondQuestion: vi.fn(), respondApproval: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Whether line breaks reach the screen is the browser's to say: `innerText` follows what is rendered.
it("shows a message to be allowed in full, line by line", () => {
  const detail = "Send a message to the session “Release”.\nIts permission: Full Access.\n\nMessage:\nrm -rf build\n  then push";
  render(<PendingRequestCard threadId="t" requests={[{
    kind: "question", id: "q", title: "Allow this?",
    fields: [{ title: detail, field: "answer", kind: "Choice", note: null,
      options: [{ value: "allow", label: "Allow once", description: null }] }],
  }]} />);
  expect(screen.getByText(/rm -rf build/).innerText).toBe(detail);
});

// Whether a card is clamped is the browser's to say: happy-dom gives every element a size of zero.
it("clamps a long question in the docked card, but lets it grow inline with the timeline", () => {
  const fields = Array.from({ length: 12 }, (_, at) => ({
    title: `Question ${at + 1}?`, field: `q${at}`, kind: "Choice" as const,
    options: [{ value: "yes", label: "Yes", description: null }], note: null,
  }));
  const request = { kind: "question" as const, id: "q", title: "Many questions", fields };
  const clamp = window.innerHeight * 0.45;

  const docked = render(<PendingRequestCard threadId="t" requests={[request]} />);
  const dockedCard = document.querySelector<HTMLElement>('[data-pending-request="chat"]')!;
  expect(dockedCard.getBoundingClientRect().height).toBeLessThanOrEqual(clamp + 1);
  expect(dockedCard.querySelector('[data-slot="scroll-area"]')).not.toBeNull();
  docked.unmount();

  render(<PendingRequestCard threadId="t" requests={[request]} inline />);
  const inlineCard = document.querySelector<HTMLElement>('[data-pending-request="chat"]')!;
  expect(inlineCard.getBoundingClientRect().height).toBeGreaterThan(clamp + 1);
  expect(inlineCard.querySelector('[data-slot="scroll-area"]')).toBeNull();
});

it("backs out of a lasting grant on a phone without answering the request", async () => {
  await page.viewport(390, 844);
  try {
    render(<PendingRequestCard threadId="t" requests={[{
      kind: "permission", id: "p", title: "Read?", tool: null, options: [
        { id: "once", name: "Allow once", kind: "allow_once" },
        { id: "always", name: "Always allow reading", kind: "allow_always" },
      ],
    }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Always allow…/ }));
    expect(screen.getByText("Always allow reading?")).toBeTruthy();
    history.back();
    await screen.findByRole("button", { name: /Always allow…/ });
    expect(respondApproval).not.toHaveBeenCalled();
  } finally {
    await page.viewport(1280, 860);
  }
});

const colours = (kind: "Choice" | "MultiChoice") => ({
  kind: "question" as const, id: "q", title: "Colour?",
  fields: [{ title: "Colour?", field: "colour", kind, note: { field: "comment", value: "None of the above" },
    options: [{ value: "red", label: "Red", description: null }, { value: "blue", label: "Blue", description: null }] }],
});

// A click leaves the option focused, and a focused button takes Enter for itself: only real input shows that.
it.each([false, true])("submits with Enter after an option is clicked (in a pane: %s)", async (embedded) => {
  render(<PendingRequestCard threadId="t" requests={[colours("Choice")]} embedded={embedded} inline={!embedded} />);
  await userEvent.click(screen.getByRole("button", { name: /Blue/ }));
  expect(screen.getByRole("button", { name: /Submit/ }).textContent).toBe("Submit");
  await userEvent.keyboard("{Enter}");
  expect(respondQuestion).toHaveBeenCalledExactlyOnceWith("t", "q", { colour: "blue" });
});

it("picks the option Tab reached before Enter submits it", async () => {
  render(<PendingRequestCard threadId="t" requests={[colours("Choice")]} inline />);
  await userEvent.click(screen.getByRole("button", { name: /Red/ }));
  await userEvent.keyboard("{Tab}{Enter}");
  expect(respondQuestion).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(respondQuestion).toHaveBeenCalledExactlyOnceWith("t", "q", { colour: "blue" });
});

it("submits every ticked option with Enter, even from one just unticked, and counts them", async () => {
  render(<PendingRequestCard threadId="t" requests={[colours("MultiChoice")]} inline />);
  await userEvent.click(screen.getByRole("button", { name: /Red/ }));
  await userEvent.click(screen.getByRole("button", { name: /Blue/ }));
  expect(screen.getByRole("button", { name: /Submit/ }).textContent).toBe("Submit (2)");
  await userEvent.click(screen.getByRole("button", { name: /Blue/ }));
  await userEvent.keyboard("{Enter}");
  expect(respondQuestion).toHaveBeenCalledExactlyOnceWith("t", "q", { colour: ["red"] });
});

it("leaves Enter on Decline to decline", async () => {
  render(<PendingRequestCard threadId="t" requests={[colours("Choice")]} inline />);
  await userEvent.click(screen.getByRole("button", { name: /Red/ }));
  screen.getByRole("button", { name: "Decline" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(respondQuestion).toHaveBeenCalledExactlyOnceWith("t", "q", null);
});
