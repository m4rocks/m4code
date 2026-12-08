import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileText } from "@/runtime/api";

const readFile = vi.fn<(path: string) => Promise<FileText>>();
const writeFile = vi.fn<(path: string, text: string) => Promise<null>>();

vi.mock("@/runtime/api", () => ({
  api: {
    readFile: (path: string) => readFile(path),
    writeFile: (path: string, text: string) => writeFile(path, text),
  },
}));

vi.mock("./monacoSetup", () => ({
  EDITOR_FONT: "monospace",
  EDITOR_OPTIONS: {},
  monacoTheme: () => "mock-theme",
}));

// Monaco cannot run without a layout engine, so the editor stands in: it reports the text it was given and lets the
// test fire the save command the pane registers.
let saveCommand: (() => void) | null = null;
let editedText = "";

vi.mock("@monaco-editor/react", () => ({
  Editor: ({
    defaultValue,
    onChange,
    onMount,
  }: {
    defaultValue?: string;
    onChange?: (value: string) => void;
    onMount?: (
      editor: { getValue: () => string; addCommand: (key: number, run: () => void) => void },
      instance: { KeyMod: { CtrlCmd: number }; KeyCode: { KeyS: number } },
    ) => void;
  }) => {
    editedText = defaultValue ?? "";
    onMount?.(
      {
        getValue: () => editedText,
        addCommand: (_key: number, run: () => void) => {
          saveCommand = run;
        },
      },
      { KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 } },
    );
    return (
      <div data-testid="monaco">
        <pre>{defaultValue}</pre>
        <button
          type="button"
          onClick={() => {
            editedText = `${editedText}edited\n`;
            onChange?.(editedText);
          }}
        >
          retype
        </button>
      </div>
    ) as ReactNode;
  },
}));

const { FileTab } = await import("./FileTab");
const { useEditor } = await import("./editorStore");

beforeEach(() => {
  useEditor.setState({ tabs: [], active: 0, drafts: {}, quickOpen: false });
  saveCommand = null;
  readFile.mockReset();
  writeFile.mockReset();
});

afterEach(cleanup);

describe("FileTab", () => {
  it("shows the file's text from the host", async () => {
    readFile.mockResolvedValue({ text: "hello\n", binary: false, size: 6 });
    render(<FileTab path="/repo/a.ts" root="/repo" />);
    expect(await screen.findByText("hello")).toBeTruthy();
  });

  it("shows a sentence instead of a binary file", async () => {
    readFile.mockResolvedValue({ text: null, binary: true, size: 12 });
    render(<FileTab path="/repo/logo.png" root="/repo" />);
    expect(await screen.findByText(/This file is binary/)).toBeTruthy();
    expect(screen.queryByTestId("monaco")).toBeNull();
  });

  it("shows a sentence instead of a file too large to edit", async () => {
    readFile.mockResolvedValue({ text: "x", binary: false, size: 5 * 1024 * 1024 });
    render(<FileTab path="/repo/huge.log" root="/repo" />);
    expect(await screen.findByText(/too large to open/)).toBeTruthy();
  });

  it("keeps unsaved text in the store while the tab is open", async () => {
    readFile.mockResolvedValue({ text: "hello\n", binary: false, size: 6 });
    render(<FileTab path="/repo/a.ts" root="/repo" />);
    await screen.findByText("hello");

    screen.getByRole("button", { name: "retype" }).click();
    expect(useEditor.getState().drafts["/repo/a.ts"]).toBe("hello\nedited\n");
  });

  it("saves on the editor's save command and clears the draft", async () => {
    readFile.mockResolvedValue({ text: "hello\n", binary: false, size: 6 });
    writeFile.mockResolvedValue(null);
    render(<FileTab path="/repo/a.ts" root="/repo" />);
    await screen.findByText("hello");

    expect(saveCommand).not.toBeNull();
    saveCommand?.();
    await waitFor(() => expect(writeFile).toHaveBeenCalledWith("/repo/a.ts", "hello\n"));
    await waitFor(() => expect(useEditor.getState().drafts["/repo/a.ts"]).toBeUndefined());
  });
});
