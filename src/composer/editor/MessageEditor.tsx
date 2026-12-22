import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor, type Editor, type JSONContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { useEffect, useLayoutEffect, useImperativeHandle, useRef, type Ref, type CSSProperties } from "react";

import type { ComposerInsert } from "@/composer/composerDraft";
import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import type { Attachment } from "@/protocol/Attachment";

import { detectTrigger, type MenuInsert, type TriggerKind } from "../composer.logic";
import { REFERENCE_NODES } from "./nodes";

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
  receive: (items: ComposerInsert[]) => void;
  /** A message the host refused, back in the box as it was sent, ahead of anything typed since. */
  restore: (doc: JSONContent) => void;
}

/**
 * The number the next attached image takes in `doc`: one past the highest so far. Numbers are kept, not recounted, so
 * "image 2" in what the user typed still means the same picture after image 1 is removed.
 */
export function nextImageNumber(doc: JSONContent | undefined): number {
  let highest = 0;
  const walk = (node: JSONContent) => {
    if (node.type === "attachmentRef" && typeof node.attrs?.index === "number") highest = Math.max(highest, node.attrs.index);
    node.content?.forEach(walk);
  };
  if (doc !== undefined) walk(doc);
  return highest + 1;
}

/** Uploaded files as the editor's attachment badges, each followed by a space; images numbered from `firstImage`. */
export function attachmentNodes(files: { attachment: Attachment; preview: string }[], firstImage: number): JSONContent[] {
  let next = firstImage;
  return files.flatMap(({ attachment, preview }) => [
    {
      type: "attachmentRef",
      attrs: {
        id: attachment.id,
        name: attachment.name,
        mime: attachment.mime,
        preview,
        index: attachment.mime.startsWith("image/") ? next++ : null,
      },
    },
    space,
  ]);
}

/**
 * A saved draft with `content` added: in front of what it held when `before`, else after it. For a composer that is
 * no longer on screen, whose thread gets back a refused message or a finished upload through its draft.
 */
export function addToDraft(saved: string, content: JSONContent[], before: boolean): string {
  const held = draftContent(saved)?.content ?? [];
  return JSON.stringify({ type: "doc", content: before ? [...content, ...held] : [...held, ...content] });
}

/** A saved draft: the editor's own document, or the plain text an older draft held. */
export function draftContent(saved: string): JSONContent | undefined {
  if (saved.trim() === "") return undefined;
  if (saved.startsWith("{")) {
    try {
      const parsed = JSON.parse(saved) as JSONContent;
      if (parsed.type === "doc") return parsed;
    } catch {
      // Not a document after all: plain text that starts with a brace.
    }
  }
  return {
    type: "doc",
    content: saved.split("\n").map((line) => ({
      type: "paragraph",
      content: line === "" ? [] : [{ type: "text", text: line }],
    })),
  };
}

/** The text of the caret's block up to the caret, each inline atom standing in as one character so offsets match. */
function textBeforeCaret(editor: Editor): { text: string; start: number } | null {
  const { selection } = editor.state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  if (!$from.parent.isTextblock) return null;
  return { text: $from.parent.textBetween(0, $from.parentOffset, undefined, "￼"), start: $from.start() };
}

function triggerAt(editor: Editor): EditorTrigger | null {
  const before = textBeforeCaret(editor);
  if (before === null) return null;
  const trigger = detectTrigger(before.text, before.text.length);
  if (trigger === null) return null;
  // `/` commands only open at the very start of the message, as the agent reads them there.
  if (trigger.kind === "slash" && editor.state.selection.$from.index(0) !== 0) return null;
  return { kind: trigger.kind, query: trigger.query, from: before.start + trigger.start, to: before.start + trigger.end };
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
  if (parsed && parsed.length > 0) return parsed;
  return text.split("\n").map((line) => ({ type: "paragraph", content: line === "" ? [] : [{ type: "text", text: line }] }));
}

export function MessageEditor({
  ref,
  label,
  placeholder,
  enterKeyHint = "send",
  initial,
  autoFocus = true,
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
  enterKeyHint?: "send" | "enter";
  initial: JSONContent | undefined;
  /** Take the caret when the box appears; a phone never does, or its keyboard would cover the page. */
  autoFocus?: boolean;
  /** After every edit: whether the editor is empty, and whether any attachment nodes exist. */
  onChange: (empty: boolean, attachmentCount: number) => void;
  onTrigger: (trigger: EditorTrigger | null) => void;
  /** Gets each key first; returning true keeps it from the editor. Dropped files are the box's to catch. */
  onKeyDown: (event: KeyboardEvent, editor: Editor) => boolean;
  onFiles: (files: File[]) => void;
  onFocus: () => void;
  onBlur?: () => void;
}) {
  // The editor is made once; the props it calls back into change every render, so it reads them through a ref.
  const latest = useRef({ onChange, onTrigger, onKeyDown, onFiles, onFocus, onBlur });
  useLayoutEffect(() => {
    latest.current = { onChange, onTrigger, onKeyDown, onFiles, onFocus, onBlur };
  });

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: false, underline: false, horizontalRule: false }),
      // Off the caret's paragraph too, for the line under a quote; the stylesheet picks which of them show it.
      Placeholder.configure({ showOnlyCurrent: false, placeholder: ({ pos }) => (pos === 0 ? placeholder : "Add a comment…") }),
      Markdown,
      ...REFERENCE_NODES,
    ],
    content: initial,
    autofocus: typeof window !== "undefined" && (!autoFocus || window.matchMedia(NARROW_QUERY).matches) ? false : "end",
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
      let attachments = 0;
      if (!current.isEmpty) {
        current.state.doc.descendants((node) => {
          if (node.type.name === "attachmentRef") attachments += 1;
        });
      }
      latest.current.onChange(current.isEmpty, attachments);
      latest.current.onTrigger(triggerAt(current));
    },
    onSelectionUpdate: ({ editor: current }) => latest.current.onTrigger(triggerAt(current)),
    onFocus: () => latest.current.onFocus(),
    onBlur: () => latest.current.onBlur?.(),
    onCreate: ({ editor: created }) => sendTextAsTyped(created),
  });
  const editorRef = useRef<Editor | null>(null);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  useEffect(() => {
    const apply = () => editor.view.dom.setAttribute("enterkeyhint", enterKeyHint);
    // In a pane still loading the box can be taken off the page and put back, with no view until it is.
    if (!editor.isDestroyed) apply();
    editor.on("mount", apply);
    return () => void editor.off("mount", apply);
  }, [editor, enterKeyHint]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor.commands.focus(),
      clear: () => {
        editor.commands.clearContent(true);
      },
      isEmpty: () => editor.isEmpty,
      markdown: () => editor.getMarkdown().trim(),
      attachmentIds: () => {
        const ids: string[] = [];
        editor.state.doc.descendants((node) => {
          if (node.type.name === "attachmentRef") ids.push(String(node.attrs.id));
        });
        return ids;
      },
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
      restore: (doc) => {
        if (editor.isEmpty) editor.commands.setContent(doc);
        else editor.chain().insertContentAt(0, doc.content ?? []).run();
        editor.commands.focus("end");
      },
      receive: (received) => {
        // A file or line already referenced in the draft is not added again, so adding a traced path twice is harmless.
        const seen = new Set<string>();
        editor.state.doc.descendants((node) => {
          if (node.type.name === "fileRef" && !node.attrs.endLine) seen.add(node.attrs.path + ":" + (node.attrs.line ?? ""));
        });
        const items = received.filter((item) => {
          if (item.kind !== "file") return true;
          const key = item.path + ":" + (item.line ?? "");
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
    }),
    [editor],
  );

  return (
    <EditorContent
      editor={editor}
      // The placeholder option is read once, with the editor; the stylesheet prefers this one, which follows the session.
      style={{ "--placeholder": JSON.stringify(placeholder) } as CSSProperties}
      className="scroll-thin max-h-52 overflow-y-auto px-3.5 pt-3 pb-2 md:px-4 md:pt-3.5 md:pb-2.5"
    />
  );
}
