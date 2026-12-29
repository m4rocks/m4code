import type { JSONContent } from "@tiptap/react";

import type { Attachment } from "@/protocol/Attachment";

import { attachmentsIn } from "../sentImages";

const space: JSONContent = { type: "text", text: " " };

/**
 * The number the next attached image takes in `doc`: one past the highest so far. Numbers are kept, not recounted, so
 * "image 2" in what the user typed still means the same picture after image 1 is removed.
 */
export function nextImageNumber(doc: JSONContent | undefined): number {
  return Math.max(0, ...attachmentsIn(doc).map(({ index }) => (typeof index === "number" ? index : 0))) + 1;
}

/** How many attachment badges a document holds, so a restored draft counts its chips from the first frame. */
export function countAttachments(doc: JSONContent | undefined): number {
  return attachmentsIn(doc).length;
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
  return { type: "doc", content: paragraphs(saved) };
}

export function paragraphs(text: string): JSONContent[] {
  return text.split("\n").map((line) => ({ type: "paragraph", content: line === "" ? [] : [{ type: "text", text: line }] }));
}
