import { beforeEach, expect, it } from "vite-plus/test";
import { useEditor } from "./editorStore";
import { tabKey } from "./editor.logic";

const file = { kind: "file", path: "/repo/src/a.ts", hostId: "a" } as const;

beforeEach(() => {
  useEditor.setState({ tabs: [], drafts: {}, active: 0, closing: null });
  useEditor.getState().open(file);
  useEditor.getState().setDraft(tabKey(file), "edited");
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
