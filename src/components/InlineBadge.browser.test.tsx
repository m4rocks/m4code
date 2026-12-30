import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, type ReactElement } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import type { Editor } from "@tiptap/react";
import { NodeSelection } from "@tiptap/pm/state";
import { FileCode } from "lucide-react";

import "@/ui/theme.css";
import { MessageEditor, type MessageEditorHandle } from "@/composer/editor/MessageEditor";

import { InlineBadge } from "./InlineBadge";

afterEach(cleanup);

function render_ui(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** The TipTap editor behind the box: TipTap keeps it on the element it edits. */
function editorOf(box: HTMLElement): Editor {
  return (box as HTMLElement & { editor: Editor }).editor;
}

/** Selects the whole of `root`'s contents, as a drag from before it to after it would. */
function selectContents(root: HTMLElement): Selection {
  const range = document.createRange();
  range.selectNodeContents(root);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

it("lets a selection run over an inline badge in message text", () => {
  // The surface a sent message draws: text that opted back into selection, with a reference badge inline.
  render_ui(
    <div className="select-text">
      <p>
        asdfasd <InlineBadge icon={<FileCode aria-hidden />} label="Hello Greeting" title="Session: Hello Greeting" /> asdf as d
      </p>
    </div>,
  );
  const badge = screen.getByTitle("Session: Hello Greeting");
  // theme.css sets user-select: none on the body; message text opts back in, and the badge must come along.
  expect(getComputedStyle(badge).userSelect).toBe("text");
  // A drag across the line highlights and copies the badge's label with the words around it.
  const selection = selectContents(badge.closest("p")!);
  expect(selection.toString()).toContain("Hello Greeting");
});

it("lets a selection run over a reference chip in the message box", async () => {
  render_ui(
    <MessageEditor
      ref={createRef<MessageEditorHandle>()}
      label="Message the agent"
      placeholder="Add a comment…"
      enterKeyHint="send"
      initial={{
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "asdfasd " },
              { type: "sessionRef", attrs: { id: "t1", title: "Hello Greeting", device: "" } },
              { type: "text", text: " asdf as d" },
            ],
          },
        ],
      }}
      empty={false}
      autoFocus={false}
      onChange={() => {}}
      onTrigger={() => {}}
      onKeyDown={() => false}
      onFiles={() => {}}
      onFocus={() => {}}
      onBlur={() => {}}
    />,
  );
  const box = screen.getByLabelText("Message the agent");
  const chip = (await screen.findByText("Hello")).closest("[data-node-view-wrapper]")!;
  expect(getComputedStyle(chip.firstElementChild!).userSelect).toBe("text");
  // A drag across the line takes the chip's label with it, once the editor has settled the selection.
  selectContents(box.querySelector("p")!);
  await waitFor(() => expect(window.getSelection()!.toString()).toContain("Hello Greeting"));
});

it("still selects a whole chip on a click in the message box", async () => {
  render_ui(
    <MessageEditor
      ref={createRef<MessageEditorHandle>()}
      label="Message the agent"
      placeholder="Add a comment…"
      enterKeyHint="send"
      initial={{
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "asdfasd " },
              { type: "sessionRef", attrs: { id: "t1", title: "Hello Greeting", device: "" } },
              { type: "text", text: " asdf as d" },
            ],
          },
        ],
      }}
      empty={false}
      autoFocus={false}
      onChange={() => {}}
      onTrigger={() => {}}
      onKeyDown={() => false}
      onFiles={() => {}}
      onFocus={() => {}}
      onBlur={() => {}}
    />,
  );
  const box = screen.getByLabelText("Message the agent");
  const label = await screen.findByText("Hello");
  // ProseMirror resolves the clicked node from the event's coordinates, so the press must land on the chip.
  const rect = label.getBoundingClientRect();
  fireEvent.mouseDown(label, { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 });
  // The chip is an atom: a click selects the whole of it, never a caret inside its label.
  const selection = editorOf(box).state.selection;
  expect(selection).toBeInstanceOf(NodeSelection);
  expect((selection as NodeSelection).node.type.name).toBe("sessionRef");
});
