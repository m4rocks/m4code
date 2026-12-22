import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";

import { QuoteCard, ReferenceBadge } from "@/components/InlineBadge";
import {
  attachmentMarker,
  citationBlock,
  fileReference,
  sessionReference,
  symbolReference,
  type InlineReference,
} from "./references.logic";

/**
 * The message box's own nodes: references drawn as badges inside the text (a file at a line or range, a code
 * symbol, another session, an attached file or image) and a citation block. Each is an atom the caret steps over and
 * Backspace removes whole, and each says what it sends through `renderMarkdown`.
 */

/** A string attribute, read from and written to its `data-` attribute so a copy and paste keeps it. */
function text(name: string) {
  return {
    default: "",
    parseHTML: (element: HTMLElement) => element.getAttribute(`data-${name}`) ?? "",
    renderHTML: (attrs: Record<string, unknown>) => ({ [`data-${name}`]: String(attrs[name] ?? "") }),
  };
}

function number(name: string) {
  return {
    default: null,
    parseHTML: (element: HTMLElement) => {
      const value = element.getAttribute(`data-${name}`);
      return value === null || value === "" ? null : Number(value);
    },
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs[name] === null || attrs[name] === undefined ? {} : { [`data-${name}`]: String(attrs[name]) },
  };
}

/** A reference node's badge, the same one the sent message draws (`components/InlineBadge.tsx`). */
function Badge({ reference, selected, preview = "" }: { reference: InlineReference; selected: boolean; preview?: string }) {
  return (
    <NodeViewWrapper as="span">
      <ReferenceBadge reference={reference} selected={selected} picture={{ preview }} />
    </NodeViewWrapper>
  );
}

function FileView({ node, selected }: NodeViewProps) {
  const { path, line, endLine } = node.attrs as { path: string; line: number | null; endLine: number | null };
  return <Badge reference={{ kind: "file", path, line, endLine }} selected={selected} />;
}

export const FileRef = Node.create({
  name: "fileRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ path: text("path"), line: number("line"), endLine: number("end-line") }),
  parseHTML: () => [{ tag: "span[data-file-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-file-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(FileView),
  renderMarkdown: (node) =>
    fileReference(String(node.attrs?.path ?? ""), node.attrs?.line ?? null, node.attrs?.endLine ?? null),
});

function SymbolView({ node, selected }: NodeViewProps) {
  const { path, line, name } = node.attrs as { path: string; line: number; name: string };
  return <Badge reference={{ kind: "symbol", path, line, name }} selected={selected} />;
}

export const SymbolRef = Node.create({
  name: "symbolRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ path: text("path"), line: number("line"), name: text("name"), kind: text("kind") }),
  parseHTML: () => [{ tag: "span[data-symbol-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-symbol-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(SymbolView),
  renderMarkdown: (node) =>
    symbolReference(String(node.attrs?.path ?? ""), Number(node.attrs?.line ?? 0), String(node.attrs?.name ?? "")),
});

function SessionView({ node, selected }: NodeViewProps) {
  const { id, title, device } = node.attrs as { id: string; title: string; device: string };
  return <Badge reference={{ kind: "session", id, title, device: device || null }} selected={selected} />;
}

export const SessionRef = Node.create({
  name: "sessionRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ id: text("id"), title: text("title"), device: text("device") }),
  parseHTML: () => [{ tag: "span[data-session-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-session-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(SessionView),
  renderMarkdown: (node) =>
    sessionReference(String(node.attrs?.id ?? ""), String(node.attrs?.title ?? ""), String(node.attrs?.device ?? "") || null),
});

/**
 * An attached file where it was pasted or dropped, as a badge. An image shows its picture in the badge while the page
 * holds it (`preview` is a blob URL, gone after a reload), and opens it on a click.
 */
function AttachmentView({ node, selected }: NodeViewProps) {
  const { name, mime, preview, index } = node.attrs as { name: string; mime: string; preview: string; index: number | null };
  return <Badge reference={{ kind: "attachment", name, mime, index }} selected={selected} preview={preview} />;
}

export const AttachmentRef = Node.create({
  name: "attachmentRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    id: text("id"),
    name: text("name"),
    mime: text("mime"),
    preview: text("preview"),
    index: number("index"),
  }),
  parseHTML: () => [{ tag: "span[data-attachment-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-attachment-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(AttachmentView),
  renderMarkdown: (node) =>
    attachmentMarker(String(node.attrs?.name ?? ""), String(node.attrs?.mime ?? ""), node.attrs?.index ?? null),
});

/** A quote of code names its lines first (`diffCitation`), and is set as code under them. */
const CODE_QUOTE = /^(\S+:\d+(?:-\d+)?(?: \(before the change\))?)\n([\s\S]*)$/;

function Cited({ text: quote }: { text: string }) {
  const code = CODE_QUOTE.exec(quote);
  if (code === null) return quote;
  return (
    <>
      <span className="block text-[13px] text-muted-foreground">{code[1]}</span>
      <code className="!bg-transparent !p-0 font-mono text-[13px] whitespace-pre-wrap">{code[2]}</code>
    </>
  );
}

/** A cited message, in the card the sent message draws its quotes in. */
function CitationView({ node, selected, deleteNode }: NodeViewProps) {
  const { text: quote } = node.attrs as { text: string };
  return (
    <NodeViewWrapper>
      <QuoteCard selected={selected} onRemove={deleteNode}>
        <Cited text={quote} />
      </QuoteCard>
    </NodeViewWrapper>
  );
}

export const Citation = Node.create({
  name: "citation",
  group: "block",
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({ text: text("text") }),
  parseHTML: () => [{ tag: "div[data-citation]" }],
  renderHTML: ({ HTMLAttributes }) => ["div", { ...HTMLAttributes, "data-citation": "" }],
  addNodeView: () => ReactNodeViewRenderer(CitationView),
  renderMarkdown: (node) => citationBlock(String(node.attrs?.text ?? "")),
});

export const REFERENCE_NODES = [FileRef, SymbolRef, SessionRef, AttachmentRef, Citation];
