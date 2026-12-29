import { beforeEach, expect, it } from "vite-plus/test";
import { useEditor } from "./editorStore";
import { tabKey } from "./editor.logic";

const file = { kind: "file", path: "/repo/src/a.ts", hostId: "a" } as const;

beforeEach(() => {
  useEditor.setState({ tabs: [], drafts: {}, bases: {}, active: 0, closing: null });
  useEditor.getState().open(file);
  useEditor.getState().setDraft(tabKey(file), "edited", "original");
});

it("keeps same-path files on two hosts separate", () => {
  useEditor.getState().open({ ...file, hostId: "b" });
  expect(useEditor.getState().tabs).toHaveLength(2);
  useEditor.getState().requestClose(1);
  expect(useEditor.getState().tabs).toEqual([file]);
});

it("keeps the active file selected when closing an earlier tab", () => {
  const editor = useEditor.getState();
  editor.open({ ...file, path: "/repo/b" });
  editor.open({ ...file, path: "/repo/c" });
  editor.activate(1);
  editor.requestClose(0);
  editor.confirmClose();
  expect(useEditor.getState().active).toBe(0);
});

it("moves unsaved text along with a folder on its own host", () => {
  useEditor.getState().moveFiles("a", "/repo/src", "/repo/lib");
  const moved = { ...file, path: "/repo/lib/a.ts" };
  expect(useEditor.getState().tabs).toEqual([moved]);
  expect(useEditor.getState().drafts).toEqual({ [tabKey(moved)]: "edited" });
});

it("keeps edits made during a save", () => {
  useEditor.getState().saved(tabKey(file), "older");
  expect(useEditor.getState().drafts[tabKey(file)]).toBe("edited");
  useEditor.getState().saved(tabKey(file), "edited");
  expect(useEditor.getState().drafts).toEqual({});
});

it("remembers what an edit started from until it is saved or dropped", () => {
  const key = tabKey(file);
  const base = () => useEditor.getState().bases[key];
  // The agent rewrote the file meanwhile, so the editor reads newer text: the edit still started from the old.
  useEditor.getState().setDraft(key, "edited more", "rewritten");
  expect(base()).toBe("original");
  // A save that lands while typing goes on is what the rest starts from.
  useEditor.getState().saved(key, "edited");
  expect(base()).toBe("edited");
  useEditor.getState().setDraft(key, null);
  expect(base()).toBeUndefined();
});

it("moves a file tab to the line it is reopened at, and leaves it otherwise", () => {
  useEditor.getState().open({ ...file, line: 12 });
  expect(useEditor.getState().tabs).toEqual([{ ...file, line: 12 }]);
  expect(useEditor.getState().active).toBe(0);
  // Reopening without a line keeps the tab exactly as it was, line included.
  useEditor.getState().open(file);
  expect(useEditor.getState().tabs).toEqual([{ ...file, line: 12 }]);
});
