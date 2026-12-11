import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { useSelection } from "@/runtime/selection";

import { EntryNote } from "./EntryNote";

afterEach(cleanup);

describe("EntryNote", () => {
  it("says a message was steered in", () => {
    render(<EntryNote origin={{ kind: "steer" }} />);
    expect(screen.getByText("Steered")).toBeDefined();
  });

  it("names the session a message came from and opens it", () => {
    render(<EntryNote origin={{ kind: "session", id: "s1", title: "Fix the build" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Fix the build" }));
    expect(useSelection.getState().threadId).toBe("s1");
  });
});
