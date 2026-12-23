/** Pure formatting and position helpers for `lsp_*` MCP tool responses. */
import { readFileSync } from "node:fs";
import { relative } from "node:path";

import { at, count, isObject, text } from "../base/json.ts";
import { charCount, firstChars } from "../base/text.ts";
import { canonical } from "../files/access.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { uriToFilePath } from "./framing.ts";

export const MAX_OUTPUT_CHARS = 12_000;

export function relDisplay(root: string, filePath: string): string {
  if (!isSameOrUnder(filePath, root)) return filePath.replaceAll("\\", "/");
  return relative(root, filePath).replaceAll("\\", "/");
}

export function uriToRel(root: string, uri: string): string {
  const path = uriToFilePath(uri);
  if (path === null) return uri;
  return relDisplay(root, canonical(path) ?? path);
}

export function truncateOutput(output: string): string {
  if (charCount(output) <= MAX_OUTPUT_CHARS) return output;
  return `${firstChars(output, MAX_OUTPUT_CHARS)}\n… [truncated to ${MAX_OUTPUT_CHARS} chars]`;
}

/** Parse 1-based `{ line, column? }` tool arguments into 0-based `[line, character]`, or `null` if invalid. */
export function oneBasedPos(args: unknown): readonly [line: number, character: number] | null {
  const line = count(at(args, "line"));
  if (line === null || line < 1) return null;
  const colRaw = count(at(args, "column"));
  const col = colRaw !== null && colRaw >= 1 ? colRaw : 1;
  return [line - 1, col - 1];
}

function splitLines(source: string): string[] {
  const trimmed = source.endsWith("\r\n") ? source.slice(0, -2) : source.endsWith("\n") ? source.slice(0, -1) : source;
  return trimmed === "" ? [] : trimmed.split(/\r?\n/);
}

export function formatDiagnostics(rel: string, items: readonly unknown[]): string {
  if (items.length === 0) return `${rel}: 0 diagnostics.`;
  const lines: string[] = [`${rel}: ${items.length} diagnostics`];
  for (const item of items.slice(0, 60)) {
    const line = (count(at(item, "range", "start", "line")) ?? 0) + 1;
    const col = (count(at(item, "range", "start", "character")) ?? 0) + 1;
    const severity = count(at(item, "severity"));
    const sev = severity === 1 ? "error" : severity === 2 ? "warning" : severity === 3 ? "info" : severity === 4 ? "hint" : "diag";
    const msg = (text(at(item, "message")) ?? "").replaceAll("\n", " ");
    lines.push(`- ${rel}:${line}:${col} [${sev}] ${msg}`);
  }
  if (items.length > 60) lines.push(`… and ${items.length - 60} more`);
  return lines.join("\n");
}

function extractLocations(result: unknown): Array<readonly [uri: string, start: number, end: number]> {
  const items = Array.isArray(result) ? result : isObject(result) ? [result] : [];
  const out: Array<readonly [string, number, number]> = [];
  for (const item of items) {
    if (!isObject(item)) continue;
    const uri = text(item["targetUri"]) ?? text(item["uri"]);
    const range = item["targetSelectionRange"] ?? item["targetRange"] ?? item["range"];
    if (uri !== null && isObject(range)) {
      const start = count(at(range, "start", "line")) ?? 0;
      const end = count(at(range, "end", "line")) ?? start;
      out.push([uri, start, end]);
    }
  }
  return out;
}

function snippetAt(uri: string, startLine: number, maxLines: number): string {
  const path = uriToFilePath(uri);
  if (path === null) return "";
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  const lines = splitLines(source);
  return lines
    .slice(startLine, startLine + maxLines)
    .map((line, offset) => `  ${String(startLine + offset + 1).padStart(4)} | ${line}`)
    .join("\n");
}

export function formatDefinitions(workspace: string, result: unknown): string {
  const locs = extractLocations(result);
  if (locs.length === 0) return "No definition found.";
  return locs
    .slice(0, 8)
    .map(([uri, start, end]) => {
      const rel = uriToRel(workspace, uri);
      const header = `${rel}:${start + 1}-${end + 1}`;
      const slice = snippetAt(uri, start, 12);
      return slice === "" ? header : `${header}\n${slice}`;
    })
    .join("\n\n");
}

export function formatReferences(workspace: string, result: unknown, limit: number): string {
  const locs = extractLocations(result);
  if (locs.length === 0) return "No references found.";
  const lines = [`${locs.length} references (showing up to ${limit}):`];
  for (const [uri, start] of locs.slice(0, limit)) {
    const rel = uriToRel(workspace, uri);
    let preview = "";
    const path = uriToFilePath(uri);
    if (path !== null) {
      try {
        preview = splitLines(readFileSync(path, "utf8"))[start]?.trim() ?? "";
      } catch {
        // Leave preview empty if the file cannot be read.
      }
    }
    lines.push(`- ${rel}:${start + 1}  ${preview}`);
  }
  return lines.join("\n");
}

function symbolKind(kind: number): string {
  switch (kind) {
    case 5:
      return "class";
    case 6:
      return "method";
    case 9:
      return "constructor";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "fn";
    case 13:
      return "var";
    case 14:
      return "const";
    case 22:
      return "enum_member";
    case 23:
      return "struct";
    default:
      return "symbol";
  }
}

function pushDocSymbols(out: string[], items: readonly unknown[], depth: number): void {
  for (const item of items) {
    if (out.length >= 120) return;
    const name = text(at(item, "name")) ?? "";
    const kind = symbolKind(count(at(item, "kind")) ?? 0);
    const line =
      (count(at(item, "selectionRange", "start", "line")) ??
        count(at(item, "range", "start", "line")) ??
        count(at(item, "location", "range", "start", "line")) ??
        0) + 1;
    out.push(`${"  ".repeat(depth)}- ${kind} ${name} (L${line})`);
    const children = at(item, "children");
    if (Array.isArray(children)) pushDocSymbols(out, children, depth + 1);
  }
}

export function formatDocumentSymbols(rel: string, result: unknown): string {
  if (!Array.isArray(result) || result.length === 0) return `${rel}: no symbols reported.`;
  const lines = [`${rel} symbols:`];
  pushDocSymbols(lines, result, 0);
  return lines.join("\n");
}

export function formatWorkspaceSymbols(workspace: string, result: unknown): string {
  if (!Array.isArray(result) || result.length === 0) return "No matching symbols.";
  const lines: string[] = [];
  for (const item of result.slice(0, 40)) {
    const name = text(at(item, "name")) ?? "";
    const kind = symbolKind(count(at(item, "kind")) ?? 0);
    const uri = text(at(item, "location", "uri")) ?? "";
    const line = (count(at(item, "location", "range", "start", "line")) ?? 0) + 1;
    lines.push(`- ${kind} ${name} · ${uriToRel(workspace, uri)}:${line}`);
  }
  return lines.join("\n");
}

export function formatHover(result: unknown): string {
  const contents = at(result, "contents");
  if (contents === undefined) return "No hover information at this position.";
  let raw = "";
  if (typeof contents === "string") {
    raw = contents;
  } else if (isObject(contents)) {
    raw = text(contents["value"]) ?? "";
  } else if (Array.isArray(contents)) {
    raw = contents
      .map((item) => (typeof item === "string" ? item : text(at(item, "value"))))
      .filter((part): part is string => part !== null)
      .join("\n\n");
  }
  const trimmed = raw.trim();
  return trimmed === "" ? "No hover information at this position." : trimmed;
}
