import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";

import { QuoteCard, ReferenceBadge } from "@/components/InlineBadge";
import { citationBlock, referenceText, type InlineReference } from "./references.logic";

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
    renderHTML: (attrs: Record<string, unknown>) => ({ [`data-${name}`]: (attrs[name] as string | null) ?? "" }),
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
      attrs[name] === null || attrs[name] === undefined ? {} : { [`data-${name}`]: String(attrs[name] as number) },
  };
}

type Attrs = Record<string, unknown>;

const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" ? value : null);

/**
 * A node drawn as an inline badge, the same one the sent message draws (`components/InlineBadge.tsx`), which sends the
 * text of the reference its attributes stand for.
 */
function badgeNode(
  name: string,
  tag: string,
  attributes: Record<string, ReturnType<typeof text> | ReturnType<typeof number>>,
  referenceOf: (attrs: Attrs) => InlineReference,
) {
  function View({ node, selected }: NodeViewProps) {
    return (
      <NodeViewWrapper as="span">
        <ReferenceBadge reference={referenceOf(node.attrs)} selected={selected} picture={{ preview: str(node.attrs.preview) }} />
      </NodeViewWrapper>
    );
  }
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    addAttributes: () => attributes,
    parseHTML: () => [{ tag: `span[data-${tag}]` }],
    renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, [`data-${tag}`]: "" }],
    addNodeView: () => ReactNodeViewRenderer(View),
    renderMarkdown: (node) => referenceText(referenceOf(node.attrs ?? {})),
  });
}

const FileRef = badgeNode(
  "fileRef",
  "file-ref",
  { path: text("path"), line: number("line"), endLine: number("end-line") },
  ({ path, line, endLine }) => ({ kind: "file", path: str(path), line: num(line), endLine: num(endLine) }),
);

const SymbolRef = badgeNode(
  "symbolRef",
  "symbol-ref",
  { path: text("path"), line: number("line"), name: text("name"), kind: text("kind") },
  ({ path, line, name }) => ({ kind: "symbol", path: str(path), line: num(line) ?? 0, name: str(name) }),
);

const SessionRef = badgeNode(
  "sessionRef",
  "session-ref",
  { id: text("id"), title: text("title"), device: text("device") },
  ({ id, title, device }) => ({ kind: "session", id: str(id), title: str(title), device: str(device) || null }),
);

/**
 * An attached file where it was pasted or dropped. An image shows its picture in the badge while the page holds it
 * (`preview` is a blob URL, gone after a reload), and opens it on a click.
 */
const AttachmentRef = badgeNode(
  "attachmentRef",
  "attachment-ref",
  { id: text("id"), name: text("name"), mime: text("mime"), preview: text("preview"), index: number("index") },
  ({ name, mime, index }) => ({ kind: "attachment", name: str(name), mime: str(mime), index: num(index) }),
);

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
  return (
    <NodeViewWrapper>
      <QuoteCard selected={selected} onRemove={deleteNode}>
        <Cited text={str(node.attrs.text)} />
      </QuoteCard>
    </NodeViewWrapper>
  );
}

const Citation = Node.create({
  name: "citation",
  group: "block",
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({ text: text("text") }),
  parseHTML: () => [{ tag: "div[data-citation]" }],
  renderHTML: ({ HTMLAttributes }) => ["div", { ...HTMLAttributes, "data-citation": "" }],
  addNodeView: () => ReactNodeViewRenderer(CitationView),
  renderMarkdown: (node) => citationBlock(str(node.attrs?.text)),
});

export const REFERENCE_NODES = [FileRef, SymbolRef, SessionRef, AttachmentRef, Citation];
