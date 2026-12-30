import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor, type Editor, type JSONContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { useEffect, useLayoutEffect, useImperativeHandle, useRef, type Ref, type CSSProperties } from "react";

import type { ComposerInsert } from "@/composer/composerDraft";
import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import type { Attachment } from "@/protocol/Attachment";

import { detectTrigger, type MenuInsert, type TriggerKind } from "../composer.logic";
import { addToDraft, attachmentNodes, draftContent, nextImageNumber, paragraphs } from "./draft.logic";
import { REFERENCE_NODES } from "./nodes";

export { addToDraft, attachmentNodes, draftContent, nextImageNumber };

/**
 * The message box's text: a rich editor where markdown shortcuts format as they are typed (`# `, `- `, `> `, ```` ``` ````,
 * `**bold**`, `` `code` ``) and references sit inline as chips. What it sends is markdown, each chip written as the
 * text its node renders. The composer around it owns sending, the menus and the files; this owns the document.
 */

/** The `/` or `@` token the caret is in, as positions in the document. */
export interface EditorTrigger {
  kind: TriggerKind;
  query: string;
  from: number;
  to: number;
}

export interface MessageEditorHandle {
  focus: () => void;
  clear: () => void;
  isEmpty: () => boolean;
  /** The message as markdown, chips included. */
  markdown: () => string;
  /** The attached files' ids, in the order they sit in the text. */
  attachmentIds: () => string[];
  json: () => JSONContent;
  /** Replaces a trigger token with what its menu picked. */
  pick: (trigger: EditorTrigger, insert: MenuInsert) => void;
  /** Puts uploaded files at the caret, an image with its picture when there is one. */
  attach: (files: { attachment: Attachment; preview: string }[]) => void;
  /** What the timeline handed over: text, or a citation block. */
  receive: (items: ComposerInsert[], sessionOf: (id: string) => MenuInsert | null) => void;
  /** A message the host refused, back in the box as it was sent, ahead of anything typed since. */
  restore: (doc: JSONContent) => void;
}

function triggerAt(editor: Editor): EditorTrigger | null {
  const { $from, empty } = editor.state.selection;
  if (!empty || !$from.parent.isTextblock) return null;
  // The caret's block up to the caret, each inline atom standing in as one character so offsets match.
  const trigger = detectTrigger($from.parent.textBetween(0, $from.parentOffset, undefined, "￼"));
  if (trigger === null) return null;
  // `/` commands only open at the very start of the message, as the agent reads them there.
  if (trigger.kind === "slash" && $from.index(0) !== 0) return null;
  return { kind: trigger.kind, query: trigger.query, from: $from.start() + trigger.start, to: $from.pos };
}

function attachmentIds(editor: Editor): string[] {
  const ids: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "attachmentRef") ids.push(String(node.attrs.id));
  });
  return ids;
}

function insertContent(insert: MenuInsert): JSONContent[] {
  switch (insert.kind) {
    case "text":
      return [{ type: "text", text: insert.text }];
    case "file":
      return [{ type: "fileRef", attrs: { path: insert.path, line: insert.line, endLine: insert.endLine } }, space];
    case "symbol":
      return [
        { type: "symbolRef", attrs: { path: insert.path, line: insert.line, name: insert.name, kind: insert.symbolKind } },
        space,
      ];
    case "session":
      return [{ type: "sessionRef", attrs: { id: insert.id, title: insert.title, device: insert.device ?? "" } }, space];
  }
}

const space: JSONContent = { type: "text", text: " " };

/**
 * Puts something dragged in at the caret, a space apart from a word it would run into. A selection is kept, the drop
 * going after it, and code takes no chips, so from inside a code block it goes on a line of its own underneath.
 */
function dropIn(editor: Editor, content: JSONContent[]): void {
  const { $to } = editor.state.selection;
  if ($to.parent.type.spec.code || !$to.parent.inlineContent) {
    const at = $to.depth === 0 ? $to.pos : $to.after();
    editor.chain().insertContentAt(at, { type: "paragraph", content }).focus().run();
    return;
  }
  const before = $to.parent.textBetween(Math.max(0, $to.parentOffset - 1), $to.parentOffset, undefined, "\uFFFC");
  editor.chain().focus().setTextSelection($to.pos).insertContent([...(/\S/.test(before) ? [space] : []), ...content]).run();
}

/**
 * The serializer backslash-escapes `_`, `*`, `` ` `` and their like in plain text and writes `<` as `&lt;`, so
 * `ask_user_async` would reach the agent, and come back on a rewind, as `ask\_user\_async`. A message is read the way
 * the user typed it, so its text goes out as it is; formatting still goes out as markdown.
 */
function sendTextAsTyped(editor: Editor): void {
  const manager = editor.markdown as unknown as { encodeTextForMarkdown?: (text: string) => string } | undefined;
  if (manager) manager.encodeTextForMarkdown = (text) => text;
}

/** A message's markdown as blocks, so a rewound message comes back formatted; plain paragraphs without a parser. */
function markdownBlocks(editor: Editor, text: string): JSONContent[] {
  const parsed = editor.markdown?.parse(text).content;
  return parsed && parsed.length > 0 ? parsed : paragraphs(text);
}

export function MessageEditor({
  ref,
  label,
  placeholder,
  enterKeyHint,
  initial,
  empty,
  autoFocus,
  menuControls,
  activeOptionId,
  onChange,
  onTrigger,
  onKeyDown,
  onFiles,
  onFocus,
  onBlur,
}: {
  ref: Ref<MessageEditorHandle>;
  label: string;
  placeholder: string;
  enterKeyHint: "send" | "enter";
  initial: JSONContent | undefined;
  /** Nothing is written, so the placeholder shows. */
  empty: boolean;
  /** Take the caret when the box appears; a phone never does, or its keyboard would cover the page. */
  autoFocus: boolean;
  /** Id of the open completion listbox, for `aria-controls`. */
  menuControls?: string;
  /** Id of the highlighted completion option, for `aria-activedescendant`. */
  activeOptionId?: string;
  /** After every edit: whether the editor is empty, and whether any attachment nodes exist. */
  onChange: (empty: boolean, attachmentCount: number) => void;
  /** `selecting` when there is none only because text is selected. */
  onTrigger: (trigger: EditorTrigger | null, selecting?: boolean) => void;
  /** Gets each key first; returning true keeps it from the editor. Dropped files are the box's to catch. */
  onKeyDown: (event: KeyboardEvent, editor: Editor) => boolean;
  onFiles: (files: File[]) => void;
  onFocus: () => void;
  onBlur: () => void;
}) {
  // The editor is made once; the props it calls back into change every render, so it reads them through a ref.
  const latest = useRef({ onChange, onTrigger, onKeyDown, onFiles, onFocus, onBlur });
  useLayoutEffect(() => {
    latest.current = { onChange, onTrigger, onKeyDown, onFiles, onFocus, onBlur };
  });

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: false, underline: false, horizontalRule: false }),
      // For the line under a quote, the caret on it or not; the stylesheet picks which of them show it.
      Placeholder.configure({ showOnlyCurrent: false, placeholder: "Add a comment…" }),
      Markdown,
      ...REFERENCE_NODES,
    ],
    content: initial,
    autofocus: !autoFocus || window.matchMedia(NARROW_QUERY).matches ? false : "end",
    editorProps: {
      attributes: {
        "aria-label": label,
        "aria-multiline": "true",
        enterkeyhint: enterKeyHint,
        role: "textbox",
        class: "composer-editor",
      },
      handleKeyDown: (_view, event) => (editorRef.current ? latest.current.onKeyDown(event, editorRef.current) : false),
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length === 0) return false;
        latest.current.onFiles(files);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      latest.current.onChange(current.isEmpty, attachmentIds(current).length);
      latest.current.onTrigger(triggerAt(current));
    },
    onSelectionUpdate: ({ editor: current }) => latest.current.onTrigger(triggerAt(current), !current.state.selection.empty),
    onFocus: () => latest.current.onFocus(),
    onBlur: () => latest.current.onBlur(),
    onCreate: ({ editor: created }) => sendTextAsTyped(created),
  });
  const editorRef = useRef<Editor | null>(null);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  useEffect(() => {
    const apply = () => {
      const dom = editor.view.dom;
      dom.setAttribute("enterkeyhint", enterKeyHint);
      if (menuControls) dom.setAttribute("aria-controls", menuControls);
      else dom.removeAttribute("aria-controls");
      if (activeOptionId) dom.setAttribute("aria-activedescendant", activeOptionId);
      else dom.removeAttribute("aria-activedescendant");
    };
    // In a pane still loading the box can be taken off the page and put back, with no view until it is.
    if (!editor.isDestroyed) apply();
    editor.on("mount", apply);
    return () => void editor.off("mount", apply);
  }, [editor, enterKeyHint, menuControls, activeOptionId]);

  useImperativeHandle(ref, () => {
    const restore = (doc: JSONContent) => {
      if (editor.isEmpty) editor.commands.setContent(doc);
      else editor.chain().insertContentAt(0, doc.content ?? []).run();
      editor.commands.focus("end");
    };
    return {
      focus: () => editor.commands.focus(),
      clear: () => void editor.commands.clearContent(true),
      isEmpty: () => editor.isEmpty,
      markdown: () => editor.getMarkdown().trim(),
      attachmentIds: () => attachmentIds(editor),
      json: () => editor.getJSON(),
      pick: (trigger, insert) => {
        editor.chain().focus().insertContentAt({ from: trigger.from, to: trigger.to }, insertContent(insert)).run();
      },
      attach: (files) => {
        editor
          .chain()
          .focus()
          .insertContent(attachmentNodes(files, nextImageNumber(editor.getJSON())))
          .run();
      },
      restore,
      receive: (received, sessionOf) => {
        // A file or line already referenced in the draft is not added again, so adding a traced path twice is harmless.
        const seen = new Set<string>();
        editor.state.doc.descendants((node) => {
          if (node.type.name === "fileRef" && !node.attrs.endLine) seen.add(`${node.attrs.path}:${node.attrs.line ?? ""}`);
        });
        for (const item of received) {
          if (item.kind === "message") restore(item.doc);
          if (item.kind !== "session") continue;
          const session = sessionOf(item.id);
          if (session === null) continue;
          dropIn(editor, insertContent(session));
        }
        const items = received.filter((item) => item.kind !== "message" && item.kind !== "session").filter((item) => {
          if (item.kind !== "file") return true;
          const key = `${item.path}:${item.line ?? ""}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        if (items.length === 0) return;
        const content = items.flatMap((item): JSONContent[] =>
          item.kind === "citation"
            ? [{ type: "citation", attrs: { text: item.text } }]
            : item.kind === "files"
              ? [{ type: "paragraph", content: attachmentNodes(item.files, nextImageNumber(editor.getJSON())) }]
              : item.kind === "file"
                ? insertContent({ kind: "file", path: item.path, line: item.line ?? null, endLine: null })
                : markdownBlocks(editor, item.text),
        );
        if (editor.isEmpty) editor.commands.setContent({ type: "doc", content: [...content, { type: "paragraph" }] });
        else editor.chain().focus("end").insertContent(content).run();
        editor.commands.focus("end");
        // Chromium can draw the caret under a new quote and yet take nothing typed there, holding the line to be not
        // editable until the caret is placed again. After the frame in which the focus above lands.
        requestAnimationFrame(() => {
          const caret = editor.isDestroyed || !editor.view.hasFocus() ? null : editor.view.dom.ownerDocument.getSelection();
          if (caret?.isCollapsed && caret.anchorNode) caret.collapse(caret.anchorNode, caret.anchorOffset);
        });
      },
    };
  }, [editor]);

  return (
    <EditorContent
      editor={editor}
      // The box's own placeholder: the extension reads its text once, with the editor, and marks the box empty by the
      // document from before the edit, so a box just cleared by a send stayed blank until it was clicked.
      data-empty={empty || undefined}
      style={{ "--placeholder": JSON.stringify(placeholder) } as CSSProperties}
      className="scroll-thin max-h-52 overflow-y-auto px-3 pt-3 pb-2 md:px-4"
    />
  );
}
