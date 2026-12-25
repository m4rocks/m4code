import { clipQuote } from "@/composer/composerDraft";

import { lineLabel } from "../composer.logic";

/**
 * What each inline item of the message box sends. The box draws them as chips; the agent gets text it can act on:
 * `@path` references its tools already read, a session it can open through m4code's `read_code_session`, a marker
 * where an attached file sits, and a quote naming who said it.
 */

export function fileReference(path: string, line: number | null, endLine: number | null): string {
  const at = lineLabel(line, endLine);
  return at === "" ? `@${path}` : `@${path}:${at}`;
}

export function symbolReference(path: string, line: number, name: string): string {
  return `\`${name}\` (@${path}:${line})`;
}

/** `device` names the computer a session is on when it is not the reader's own: its id alone may not be known there. */
export function sessionReference(id: string, title: string, device: string | null): string {
  const on = device === null ? "" : ` on device "${device}"`;
  return `the m4code session "${title}" (id ${id}${on}; read it with read_code_session)`;
}

/** `[image 2: shot.png]` for a numbered image, so "image 2" in the message names it; `[file: notes.pdf]` otherwise. */
function attachmentMarker(name: string, mime: string, index: number | null): string {
  if (!mime.startsWith("image/")) return `[file: ${name}]`;
  return index === null ? `[image: ${name}]` : `[image ${index}: ${name}]`;
}

/** A quoted copy of a message, every line marked so the agent reads it as a reference rather than a request. */
export function citationBlock(text: string): string {
  const clipped = clipQuote(text);
  if (clipped === "") return "";
  return clipped.split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n");
}

/** An inline item of a message, as the composer draws it while typing and the conversation draws it once sent. */
export type InlineReference =
  | { kind: "file"; path: string; line: number | null; endLine: number | null }
  | { kind: "symbol"; path: string; line: number; name: string }
  | { kind: "session"; id: string; title: string; device: string | null }
  | { kind: "attachment"; name: string; mime: string; index: number | null };

/** What a reference sends. */
export function referenceText(reference: InlineReference): string {
  switch (reference.kind) {
    case "file":
      return fileReference(reference.path, reference.line, reference.endLine);
    case "symbol":
      return symbolReference(reference.path, reference.line, reference.name);
    case "session":
      return sessionReference(reference.id, reference.title, reference.device);
    case "attachment":
      return attachmentMarker(reference.name, reference.mime, reference.index);
  }
}

/**
 * The text each serializer above writes, found again in a sent message. A plain code span is matched only so that an
 * `@` inside one stays text; a file reference starts at an `@` with nothing but a space or bracket before it, so an
 * email address is not one.
 */
const REFERENCE =
  /`([^`\n]+)` \(@([^\s()]+):(\d+)\)|`[^`\n]+`|the m4code session "(.*?)" \(id ([^;\s)]+)(?: on device "([^"\n]*)")?; read it with read_code_session\)|\[(image|file)(?: (\d+))?: ([^\]\n]+)\]|(?<![^\s(])@([^\s@`]+)/g;

const FENCE = /(```[\s\S]*?(?:```|$))/;

/** A message split into its text and the references in it, in order. Fenced code is left as text. */
export function parseReferences(text: string, { attachmentsOnly = false }: { attachmentsOnly?: boolean } = {}): (string | InlineReference)[] {
  const out: (string | InlineReference)[] = [];
  const push = (part: string | InlineReference) => {
    const last = out.at(-1);
    if (typeof part === "string" && typeof last === "string") out[out.length - 1] = last + part;
    else if (part !== "") out.push(part);
  };
  text.split(FENCE).forEach((chunk, index) => {
    if (index % 2 === 1) {
      push(chunk);
      return;
    }
    let at = 0;
    for (const match of chunk.matchAll(REFERENCE)) {
      push(chunk.slice(at, match.index));
      at = match.index + match[0].length;
      const [whole, name, symbolPath, symbolLine, title, id, device, attachmentKind, imageIndex, attachmentName, file] = match;
      if (attachmentsOnly && attachmentKind === undefined) push(whole);
      else if (name !== undefined) push({ kind: "symbol", path: symbolPath!, line: Number(symbolLine), name });
      else if (title !== undefined) push({ kind: "session", id: id!, title, device: device ?? null });
      else if (attachmentKind !== undefined)
        push({
          kind: "attachment",
          name: attachmentName!,
          mime: attachmentKind === "image" ? "image/*" : "",
          index: imageIndex === undefined ? null : Number(imageIndex),
        });
      else if (file !== undefined) {
        // A sentence's closing punctuation is not part of the path.
        const trail = /[.,;:!?)\]'"]+$/.exec(file)?.[0] ?? "";
        const reference = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(file.slice(0, file.length - trail.length));
        if (reference === null) push(whole);
        else {
          const [, path, line, endLine] = reference;
          push({ kind: "file", path: path!, line: line === undefined ? null : Number(line), endLine: endLine === undefined ? null : Number(endLine) });
          push(trail);
        }
      } else push(whole);
    }
    push(chunk.slice(at));
  });
  return out;
}

/** `text` without the markers of the files called `names`, one marker for each; any other marker is the writer's words. */
export function withoutAttachments(text: string, names: string[]): string {
  const left = [...names];
  return parseReferences(text, { attachmentsOnly: true })
    .map((part) => {
      if (typeof part === "string" || part.kind !== "attachment") return typeof part === "string" ? part : "";
      const at = left.indexOf(part.name);
      if (at < 0) return attachmentMarker(part.name, part.mime, part.index);
      left.splice(at, 1);
      return "";
    })
    .join("")
    .trim();
}

/** The link scheme a sent message's references travel under through the markdown renderer, to be drawn as badges. */
const REFERENCE_SCHEME = "m4ref:";

/** A sent message's markdown with each reference turned into a link the renderer draws as its badge. */
export function referenceLinks(text: string): string {
  return parseReferences(text)
    .map((part) =>
      typeof part === "string"
        ? part
        : // Markdown ends a link's address at an unmatched parenthesis, which `encodeURIComponent` leaves alone.
          `[${part.kind}](${REFERENCE_SCHEME}${encodeURIComponent(JSON.stringify(part)).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)})`,
    )
    .join("");
}

/** The reference a link from `referenceLinks` carries, or null for any other link. */
export function referenceFromHref(href: string): InlineReference | null {
  if (!href.startsWith(REFERENCE_SCHEME)) return null;
  try {
    return JSON.parse(decodeURIComponent(href.slice(REFERENCE_SCHEME.length))) as InlineReference;
  } catch {
    return null;
  }
}
