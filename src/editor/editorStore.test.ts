import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useShellLayout } from "@/shell/layout";

import { useEditor } from "./editorStore";

function reset(): void {
  useEditor.setState({ tabs: [], active: 0, drafts: {}, closing: null, quickOpen: false });
  useShellLayout.setState({ split: null });
}

describe("useEditor", () => {
  beforeEach(reset);

  it("opens a tab and focuses it", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "diff", cwd: "/repo" });
    expect(useEditor.getState().tabs).toHaveLength(2);
    expect(useEditor.getState().active).toBe(1);
  });

  it("focuses a tab that is already open instead of adding a second", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/b.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    expect(useEditor.getState().tabs).toHaveLength(2);
    expect(useEditor.getState().active).toBe(0);
  });

  it("tells the worktree diff and the staged diff apart", () => {
    useEditor.getState().open({ kind: "diff", cwd: "/repo", path: "src/a.ts" });
    useEditor.getState().open({ kind: "diff", cwd: "/repo", path: "src/a.ts", staged: true });
    expect(useEditor.getState().tabs).toHaveLength(2);
  });

  it("shows the editor pane", () => {
    useEditor.getState().open({ kind: "checkpoint", threadId: "t1", ordinal: 2 });
    expect(useShellLayout.getState().split).toEqual({ kind: "editor" });
  });

  it("closes the front tab and leaves its neighbour in front", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/b.ts" });
    useEditor.getState().close(1);
    expect(useEditor.getState().tabs.map((tab) => tab.kind === "file" && tab.path)).toEqual(["/repo/a.ts"]);
    expect(useEditor.getState().active).toBe(0);
  });

  it("closes by tab value", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "checkpoint", threadId: "t1", ordinal: 1 });
    useEditor.getState().closeTab({ kind: "checkpoint", threadId: "t1", ordinal: 1 });
    expect(useEditor.getState().tabs).toHaveLength(1);
  });

  it("closing nothing leaves the pane as it was", () => {
    useEditor.getState().close(3);
    useEditor.getState().closeTab({ kind: "file", path: "/repo/unknown.ts" });
    expect(useEditor.getState().tabs).toEqual([]);
    expect(useEditor.getState().active).toBe(0);
  });

  it("keeps a draft until the text is saved", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().setDraft("/repo/a.ts", "half typed");
    expect(useEditor.getState().drafts["/repo/a.ts"]).toBe("half typed");
    useEditor.getState().setDraft("/repo/a.ts", null);
    expect(useEditor.getState().drafts["/repo/a.ts"]).toBeUndefined();
  });

  it("asks before closing a tab that holds unsaved text", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().setDraft("/repo/a.ts", "half typed");

    useEditor.getState().requestClose(0);
    expect(useEditor.getState().tabs).toHaveLength(1);
    expect(useEditor.getState().closing).toBe(0);

    // Declining keeps the tab and the text.
    useEditor.getState().cancelClose();
    expect(useEditor.getState().closing).toBeNull();
    expect(useEditor.getState().drafts["/repo/a.ts"]).toBe("half typed");

    useEditor.getState().requestClose(0);
    useEditor.getState().confirmClose();
    expect(useEditor.getState().tabs).toEqual([]);
    expect(useEditor.getState().drafts).toEqual({});
    expect(useEditor.getState().closing).toBeNull();
  });

  it("closes a tab without unsaved text straight away", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "diff", cwd: "/repo" });

    useEditor.getState().requestClose(0);
    expect(useEditor.getState().tabs).toHaveLength(1);
    expect(useEditor.getState().closing).toBeNull();
  });

  it("forgets the draft of a closed file", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().setDraft("/repo/a.ts", "half typed");
    useEditor.getState().close(0);
    expect(useEditor.getState().drafts).toEqual({});
  });

  it("activates a tab in range and ignores one out of range", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().open({ kind: "file", path: "/repo/b.ts" });
    useEditor.getState().activate(0);
    expect(useEditor.getState().active).toBe(0);
    useEditor.getState().activate(7);
    expect(useEditor.getState().active).toBe(0);
  });

  it("opens and closes the file finder", () => {
    useEditor.getState().setQuickOpen(true);
    expect(useEditor.getState().quickOpen).toBe(true);
    useEditor.getState().setQuickOpen(false);
    expect(useEditor.getState().quickOpen).toBe(false);
  });
});
