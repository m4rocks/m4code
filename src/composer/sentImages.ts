import type { JSONContent } from "@tiptap/react";

/**
 * Which picture each numbered image of a sent message was. The message's text says only `[image 2: shot.png]`, which is
 * all the agent needs; the conversation needs the attachment to show it, so the composer notes it here as it sends, per
 * session, in local storage. A picture this page still holds (the blob the upload came from) is kept in memory too.
 */

interface SentImage {
  id: string;
  /** A blob URL while this page holds the file; empty after a reload. */
  preview: string;
}

const STORAGE_KEY = "m4code.sentImages";
const previews = new Map<string, string>();

function key(index: number, name: string): string {
  return `${index}:${name}`;
}

function stored(): Record<string, Record<string, string>> {
  try {
    return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, Record<string, string>>;
  } catch {
    return {};
  }
}

/** The attributes of every attachment badge in a message, in the order they sit in it. */
export function attachmentsIn(doc: JSONContent | undefined): Record<string, unknown>[] {
  if (doc?.type === "attachmentRef") return doc.attrs ? [doc.attrs] : [];
  return doc?.content?.flatMap(attachmentsIn) ?? [];
}

/** Notes the numbered images in a message the composer is sending to `threadId`. */
export function rememberSentImages(threadId: string, doc: JSONContent): void {
  const found: Record<string, string> = {};
  for (const { index, id, name, preview } of attachmentsIn(doc)) {
    if (typeof index !== "number" || typeof id !== "string") continue;
    found[key(index, typeof name === "string" ? name : "")] = id;
    if (typeof preview === "string" && preview !== "") previews.set(id, preview);
  }
  if (Object.keys(found).length === 0) return;
  const all = stored();
  all[threadId] = { ...all[threadId], ...found };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Without storage the pictures show until a reload, from the blobs kept above.
  }
}

/** The picture behind `[image index: name]` in one of `threadId`'s messages, if this device sent it. */
export function sentImage(threadId: string, index: number, name: string): SentImage | null {
  const id = stored()[threadId]?.[key(index, name)];
  return id === undefined ? null : { id, preview: previews.get(id) ?? "" };
}
