import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PendingRequestCard } from "./PendingRequests";
import "@/ui/theme.css";

vi.mock("../actions", () => ({ respondQuestion: vi.fn(), respondApproval: vi.fn() }));
afterEach(cleanup);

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
