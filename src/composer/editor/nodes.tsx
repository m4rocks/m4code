import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { Braces, FileCode, ImageIcon, MessageSquare, MessageSquareQuote, Paperclip, X } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

import { lineLabel } from "../composer.logic";
import {
  attachmentMarker,
  citationBlock,
  fileReference,
  sessionReference,
  symbolReference,
} from "./references.logic";

/**
 * The message box's own nodes: references drawn as chips inside the text (a file at a line or range, a code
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

/** An inline chip: an icon, a label, and the full reference as its tooltip. */
function Chip({ icon, label, title, selected }: { icon: ReactNode; label: string; title: string; selected: boolean }) {
  return (
    <NodeViewWrapper
      as="span"
      title={title}
      className={cn(
        "mx-px inline-flex max-w-[280px] items-center gap-1 rounded-[5px] border border-border bg-muted px-1 py-px align-baseline text-[12.5px] leading-[1.35] text-foreground",
        selected && "border-ring ring-1 ring-ring/40",
      )}
    >
      <span className="shrink-0 text-muted-foreground [&_svg]:size-3">{icon}</span>
      <span className="truncate">{label}</span>
    </NodeViewWrapper>
  );
}

function fileName(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? path : path.slice(cut + 1);
}

function FileView({ node, selected }: NodeViewProps) {
  const { path, line, endLine } = node.attrs as { path: string; line: number | null; endLine: number | null };
  const at = lineLabel(line, endLine);
  return (
    <Chip
      icon={<FileCode aria-hidden />}
      label={at === "" ? fileName(path) : `${fileName(path)}:${at}`}
      title={fileReference(path, line, endLine)}
      selected={selected}
    />
  );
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
  return <Chip icon={<Braces aria-hidden />} label={name} title={symbolReference(path, line, name)} selected={selected} />;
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
  const { id, title } = node.attrs as { id: string; title: string };
  return (
    <Chip icon={<MessageSquare aria-hidden />} label={title} title={sessionReference(id, title)} selected={selected} />
  );
}

export const SessionRef = Node.create({
  name: "sessionRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ id: text("id"), title: text("title") }),
  parseHTML: () => [{ tag: "span[data-session-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-session-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(SessionView),
  renderMarkdown: (node) => sessionReference(String(node.attrs?.id ?? ""), String(node.attrs?.title ?? "")),
});

/**
 * An attached file where it was pasted or dropped. An image shows its picture while the page holds it (`preview` is
 * a blob URL, gone after a reload, when the chip falls back to its name).
 */
function AttachmentView({ node, selected, deleteNode }: NodeViewProps) {
  const { name, mime, preview } = node.attrs as { name: string; mime: string; preview: string };
  const image = mime.startsWith("image/");
  if (image && preview !== "") {
    return (
      <NodeViewWrapper
        as="span"
        title={name}
        className={cn(
          "group/image relative mx-px inline-block h-12 overflow-hidden rounded-[6px] border border-border align-bottom",
          selected && "border-ring ring-1 ring-ring/40",
        )}
      >
        <img src={preview} alt={name} className="h-full w-auto max-w-[160px] object-cover" draggable={false} />
        <button
          type="button"
          aria-label={`Remove ${name}`}
          onClick={deleteNode}
          className="absolute top-0.5 right-0.5 hidden size-4 items-center justify-center rounded-full bg-background/90 text-foreground group-hover/image:flex"
        >
          <X aria-hidden className="size-3" />
        </button>
      </NodeViewWrapper>
    );
  }
  return (
    <Chip
      icon={image ? <ImageIcon aria-hidden /> : <Paperclip aria-hidden />}
      label={name}
      title={name}
      selected={selected}
    />
  );
}

export const AttachmentRef = Node.create({
  name: "attachmentRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ id: text("id"), name: text("name"), mime: text("mime"), preview: text("preview") }),
  parseHTML: () => [{ tag: "span[data-attachment-ref]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, "data-attachment-ref": "" }],
  addNodeView: () => ReactNodeViewRenderer(AttachmentView),
  renderMarkdown: (node) => attachmentMarker(String(node.attrs?.name ?? ""), String(node.attrs?.mime ?? "")),
});

/** A cited message: the quote, clipped to a few lines, under the name of who said it. */
function CitationView({ node, selected, deleteNode }: NodeViewProps) {
  const { text: quote, source } = node.attrs as { text: string; source: string };
  return (
    <NodeViewWrapper
      className={cn(
        "group/citation relative my-1 flex gap-2 rounded-[6px] border border-border border-l-2 border-l-muted-foreground/50 bg-muted/50 py-1.5 pr-6 pl-2",
        selected && "border-ring ring-1 ring-ring/40",
      )}
    >
      <MessageSquareQuote aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[11px] font-medium text-muted-foreground">{source}</span>
        <span className="line-clamp-3 text-[12.5px] whitespace-pre-wrap text-foreground/90">{quote}</span>
      </span>
      <button
        type="button"
        aria-label="Remove the citation"
        onClick={deleteNode}
        className="absolute top-1 right-1 hidden size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground group-hover/citation:flex"
      >
        <X aria-hidden className="size-3" />
      </button>
    </NodeViewWrapper>
  );
}

export const Citation = Node.create({
  name: "citation",
  group: "block",
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({ text: text("text"), source: text("source") }),
  parseHTML: () => [{ tag: "div[data-citation]" }],
  renderHTML: ({ HTMLAttributes }) => ["div", { ...HTMLAttributes, "data-citation": "" }],
  addNodeView: () => ReactNodeViewRenderer(CitationView),
  renderMarkdown: (node) => citationBlock(String(node.attrs?.text ?? ""), String(node.attrs?.source ?? "")),
});

export const REFERENCE_NODES = [FileRef, SymbolRef, SessionRef, AttachmentRef, Citation];
