import { quoteBlock } from "@/chat/composerDraft";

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

export function sessionReference(id: string, title: string): string {
  return `the m4code session "${title}" (id ${id}; read it with read_code_session)`;
}

export function attachmentMarker(name: string, mime: string): string {
  return mime.startsWith("image/") ? `[image: ${name}]` : `[file: ${name}]`;
}

export function citationBlock(text: string, source: string): string {
  const quoted = quoteBlock(text);
  return quoted === "" ? "" : `${quoted}\n>\n> — ${source}`;
}
