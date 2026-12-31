import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { RpcError } from "@/runtime/rpc";

import { tabKey } from "../editor.logic";
import { useEditor } from "../editorStore";
import { FileTab } from "./FileTab";

/** Saving against a disk that others write to, with the host's own check stood in for. */

const disk = vi.hoisted(() => ({ text: "original" as string | null, changed: () => {}, save: () => {} }));

vi.mock("@monaco-editor/react", () => ({
  Editor: ({ defaultValue, onMount, onChange }: {
    defaultValue: string;
    onMount: (editor: unknown, monaco: unknown) => void;
    onChange: (value: string) => void;
  }) => (
    <textarea
      aria-label="Editor"
      defaultValue={defaultValue}
      ref={(box) => {
        if (box === null) return;
        const editor = { getValue: () => box.value, addCommand: (_: number, run: () => void) => (disk.save = run) };
        onMount(editor, { KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 } });
      }}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));
vi.mock("../monacoSetup", () => ({ EDITOR_OPTIONS: {}, modelPath: (path: string) => path, monacoTheme: () => "dark" }));
vi.mock("../languageServer", () => ({ ensureLanguageServer: () => {} }));
vi.mock("@/runtime/boot", () => ({
  subscribeHostEvents: (listener: (method: string, params: unknown, from: string) => void) => {
    disk.changed = () => listener("event", { type: "filesChanged", root: "/repo", paths: ["a.txt"] }, "h");
    return () => {};
  },
}));
const writeFile = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  const readFile = async () => {
    if (disk.text === null) throw new RpcError("There is no such file.", "not_found");
    return { text: disk.text, binary: false, size: disk.text.length };
  };
  return { ...actual, api: { ...actual.api, readFile, writeFile } };
});

const tab = { kind: "file", path: "/repo/a.txt", hostId: "h" } as const;
const draft = () => useEditor.getState().drafts[tabKey(tab)];

async function edit(text: string) {
  render(<FileTab tab={tab} root={null} />);
  await waitFor(() => expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).toBe("original"));
  fireEvent.change(screen.getByLabelText("Editor"), { target: { value: text } });
  expect(draft()).toBe(text);
}

beforeEach(() => {
  disk.text = "original";
  useEditor.setState({ tabs: [tab], active: 0, drafts: {}, bases: {} });
  writeFile.mockReset().mockImplementation(async (_path: string, text: string, _host: string, over?: string | null) => {
    if (over !== undefined && disk.text !== over) throw new RpcError("changed", "conflict");
    disk.text = text;
    return null;
  });
});
afterEach(cleanup);

it("never lets a second save of the same edit undo what an agent wrote after the first", async () => {
  await edit("mine");
  writeFile.mockImplementationOnce(async () => {
    disk.text = "the agent's, right after";
    return null;
  });
  await act(async () => {
    disk.save();
    disk.save();
  });
  await waitFor(() => expect(draft()).toBeUndefined());
  expect(disk.text).toBe("the agent's, right after");
});

it("asks before saving over newer text, and saves once told to", async () => {
  await edit("mine");
  disk.text = "the agent's";
  await act(async () => disk.save());
  fireEvent.click(await screen.findByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(draft()).toBeUndefined());
  expect(disk.text).toBe("mine");
});

it("keeps a missing file's tab open with the unreadable view", async () => {
  disk.text = null;
  render(<FileTab tab={tab} root={null} />);
  expect(await screen.findByText("This file could not be read.")).toBeDefined();
  expect(useEditor.getState().tabs).toHaveLength(1);
});

it("re-reads after a failed save so a disk change that arrived meanwhile is shown", async () => {
  await edit("mine");
  disk.text = "the agent's";
  writeFile.mockRejectedValueOnce(new Error("disk full"));
  await act(async () => disk.save());
  expect(await screen.findByRole("button", { name: "Overwrite with mine" })).toBeDefined();
  expect(draft()).toBe("mine");
});

it("has nothing left to save once the disk holds the same text", async () => {
  await edit("same");
  disk.text = "same";
  await act(async () => disk.save());
  await waitFor(() => expect(draft()).toBeUndefined());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps an edit whose file was deleted, and puts the file back only when asked", async () => {
  await edit("mine");
  disk.text = null;
  await act(async () => disk.changed());
  const again = await screen.findByRole("button", { name: "Save it again" });
  expect(draft()).toBe("mine");
  expect(disk.text).toBeNull();
  fireEvent.click(again);
  await waitFor(() => expect(disk.text).toBe("mine"));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("asks again when a deleted file came back before it was saved again", async () => {
  await edit("mine");
  disk.text = null;
  await act(async () => disk.changed());
  const again = await screen.findByRole("button", { name: "Save it again" });
  disk.text = "the agent's";
  fireEvent.click(again);
  await screen.findByRole("button", { name: "Overwrite with mine" });
  expect(disk.text).toBe("the agent's");
  expect(draft()).toBe("mine");
});
