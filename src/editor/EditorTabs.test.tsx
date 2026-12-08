import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EditorTabs } from "./EditorTabs";
import { useEditor } from "./editorStore";

beforeEach(() => {
  useEditor.setState({ tabs: [], active: 0, drafts: {}, quickOpen: false });
});

afterEach(cleanup);

describe("EditorTabs", () => {
  it("marks the front tab and the unsaved file", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/src/a.ts" });
    useEditor.getState().open({ kind: "checkpoint", threadId: "t1", ordinal: 2 });
    useEditor.getState().setDraft("/repo/src/a.ts", "edited");

    render(<EditorTabs />);

    expect(screen.getByText("a.ts").closest("[aria-current]")).toBeNull();
    expect(screen.getByText("Checkpoint 2").closest("[aria-current]")).not.toBeNull();
    expect(screen.getByLabelText("Unsaved changes")).toBeTruthy();
  });

  it("activates a tab on click", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/src/a.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/src/b.ts" });

    render(<EditorTabs />);
    fireEvent.click(screen.getByText("a.ts"));

    expect(useEditor.getState().active).toBe(0);
  });

  it("closes with the button and with a middle click", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/src/a.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/src/b.ts" });

    render(<EditorTabs />);
    fireEvent.click(screen.getByLabelText("Close a.ts"));
    expect(useEditor.getState().tabs).toHaveLength(1);

    fireEvent(screen.getByText("b.ts"), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(useEditor.getState().tabs).toHaveLength(0);
  });

  it("shows nothing when nothing is open", () => {
    const { container } = render(<EditorTabs />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});
