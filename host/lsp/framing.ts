/** LSP base protocol framing (`Content-Length` in UTF-8 bytes), file URI helpers, and Monaco client rewrites. */
import { readdirSync } from "node:fs";
import { basename, isAbsolute, join, parse as parsePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { isObject, text } from "../base/json.ts";
import { cleanPath } from "../platform/paths.ts";

/** The biggest message the relay accepts from a server, so a broken one cannot make the host allocate without bound. */
export const MAX_MESSAGE = 64 * 1024 * 1024;
/** Guard against a broken server emitting an unbounded non-LSP line without a newline. */
const MAX_HEADER_LINE = 64 * 1024;

const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/** Frame one JSON-RPC message in the LSP base protocol (`Content-Length` header in bytes + UTF-8 body). */
export function frameMessage(body: unknown): Buffer {
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  const header = Buffer.from(`Content-Length: ${encoded.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, encoded]);
}

export interface MessageParser {
  readonly push: (chunk: Buffer) => void;
  readonly failed: () => boolean;
}

/**
 * Incremental `Content-Length` framed JSON-RPC parser backed by a queue of Buffer slices with no repeated copying.
 * Calls `onMessage` for each complete JSON message; calls `onError` once if the stream violates framing or JSON.
 */
export function createMessageParser(onMessage: (message: unknown) => void, onError: () => void): MessageParser {
  const chunks: Buffer[] = [];
  let headOffset = 0;
  let buffered = 0;
  let mode: "headers" | "body" = "headers";
  let contentLength: number | null = null;
  let bodyLength = 0;
  let broken = false;

  const fail = () => {
    if (broken) return;
    broken = true;
    chunks.length = 0;
    headOffset = 0;
    buffered = 0;
    onError();
  };

  /** Byte length from the read cursor through the next `\n`, or `-1` if none is buffered yet. */
  const findNewlineLength = (): number => {
    let seen = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const start = i === 0 ? headOffset : 0;
      const nl = chunk.indexOf(0x0a, start);
      if (nl >= 0) return seen + (nl - start) + 1;
      seen += chunk.length - start;
    }
    return -1;
  };

  /** Consume exactly `length` bytes from the queue: zero-copy subarray when inside one chunk, single copy otherwise. */
  const takeBytes = (length: number): Buffer => {
    if (length === 0) return Buffer.alloc(0);
    const first = chunks[0]!;
    const avail = first.length - headOffset;
    if (avail >= length) {
      const slice = first.subarray(headOffset, headOffset + length);
      headOffset += length;
      if (headOffset === first.length) {
        chunks.shift();
        headOffset = 0;
      }
      buffered -= length;
      return slice;
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const head = chunks[0]!;
      const copyLen = Math.min(head.length - headOffset, length - written);
      head.copy(out, written, headOffset, headOffset + copyLen);
      written += copyLen;
      headOffset += copyLen;
      if (headOffset === head.length) {
        chunks.shift();
        headOffset = 0;
      }
    }
    buffered -= length;
    return out;
  };

  const drain = () => {
    while (!broken) {
      if (mode === "headers") {
        const lineLen = findNewlineLength();
        if (lineLen < 0) {
          if (buffered > MAX_HEADER_LINE) fail();
          return;
        }
        if (lineLen > MAX_HEADER_LINE) {
          fail();
          return;
        }
        const line = takeBytes(lineLen).toString("utf8").trimEnd();
        if (line === "") {
          if (contentLength === null || contentLength > MAX_MESSAGE) {
            fail();
            return;
          }
          bodyLength = contentLength;
          contentLength = null;
          mode = "body";
        } else {
          const colon = line.indexOf(":");
          if (colon >= 0 && line.slice(0, colon).toLowerCase() === "content-length") {
            const raw = line.slice(colon + 1).trim();
            const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
            contentLength = Number.isSafeInteger(parsed) ? parsed : null;
          }
        }
      } else {
        if (buffered < bodyLength) return;
        const rawBody = takeBytes(bodyLength);
        mode = "headers";
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString("utf8"));
        } catch {
          fail();
          return;
        }
        onMessage(parsed);
      }
    }
  };

  return {
    push: (chunk) => {
      if (broken || chunk.length === 0) return;
      chunks.push(chunk);
      buffered += chunk.length;
      drain();
    },
    failed: () => broken,
  };
}

/**
 * Reads `Content-Length` framed JSON-RPC messages from `stream`. Calls `onEnd` once when the stream ends, errors, or
 * produces invalid framing/JSON. Returns a detach function that stops delivery immediately.
 */
export function readMessages(stream: Readable, onMessage: (message: unknown) => void, onEnd: () => void): () => void {
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    stream.off("data", onData);
    stream.off("end", finish);
    stream.off("close", finish);
    stream.off("error", finish);
    onEnd();
  };
  const parser = createMessageParser(
    (msg) => {
      if (!ended) onMessage(msg);
    },
    finish,
  );
  const onData = (chunk: Buffer | string) => {
    parser.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
  };
  stream.on("data", onData);
  stream.once("end", finish);
  stream.once("close", finish);
  stream.once("error", finish);
  return () => {
    ended = true;
    stream.off("data", onData);
    stream.off("end", finish);
    stream.off("close", finish);
    stream.off("error", finish);
  };
}

/** Writes `data` to a child process stdin pipe, failing if the pipe is closed or errors. */
export const writeBuffer = (stdin: Writable, data: Buffer): Effect.Effect<void, Failure> =>
  Effect.callback<void, Failure>((resume) => {
    if (stdin.destroyed || !stdin.writable) {
      resume(Effect.fail(failure("broken pipe")));
      return;
    }
    let settled = false;
    const done = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      stdin.off("error", onError);
      if (error) resume(Effect.fail(failure(error.message, error)));
      else resume(Effect.void);
    };
    const onError = (error: Error) => done(error);
    stdin.once("error", onError);
    try {
      stdin.write(data, (error) => done(error));
    } catch (error) {
      done(error instanceof Error ? error : new Error(messageOf(error)));
    }
  });

/** Normalize Windows drive letter to uppercase in `file:///c:/...`, matching Rust `url::Url::from_file_path`. */
function normalizeDriveCase(uri: string): string {
  return process.platform === "win32" ? uri.replace(/^file:\/\/\/([a-z]):/, (_, drive: string) => `file:///${drive.toUpperCase()}:`) : uri;
}

/** `file://` URI for an absolute file path, or `null` when not absolute. */
export function pathToUri(filePath: string): string | null {
  const clean = cleanPath(filePath);
  if (!isAbsolute(clean)) return null;
  try {
    return normalizeDriveCase(pathToFileURL(clean).href);
  } catch {
    return null;
  }
}

/** `file://` URI for an absolute directory path with trailing slash, matching Rust `url::Url::from_directory_path`. */
export function directoryUri(dirPath: string): string | null {
  const uri = pathToUri(dirPath);
  if (uri === null) return null;
  return uri.endsWith("/") ? uri : `${uri}/`;
}

/** Local filesystem path for a `file:` URI, or `null` for non-file or malformed URIs. */
export function uriToFilePath(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

/**
 * Points an `initialize` request at the project: its folder as the root and only workspace folder. Monaco's client
 * sends `rootUri: null`, and without a root the server finds neither the project's TypeScript nor its `tsconfig.json`.
 */
export function rooted(message: unknown, root: string): void {
  if (!isObject(message)) return;
  const params = message["params"];
  if (!isObject(params)) return;
  const uri = directoryUri(root);
  if (uri === null) return;
  const name = basename(root);
  const mutable = params as Record<string, unknown>;
  mutable["rootUri"] = uri;
  mutable["rootPath"] = root;
  mutable["workspaceFolders"] = [{ uri, name }];
}

/**
 * Monaco's client lowercases the URI it opens, changes and closes a document by, while its requests name the file as
 * it is; the server then answers every request with "not opened". The file's real name puts the two back together,
 * on Linux too, where the lowercased path names nothing.
 */
export function trueCaseUri(uri: string): string | null {
  const filePath = uriToFilePath(uri);
  if (filePath === null) return null;
  const parsed = parsePath(filePath);
  let real = parsed.root;
  if (process.platform === "win32" && /^[a-z]:/.test(real)) {
    real = real[0]!.toUpperCase() + real.slice(1);
  }
  const rest = filePath.slice(parsed.root.length);
  const segments = rest.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
  for (const segment of segments) {
    let entries: string[];
    try {
      entries = readdirSync(real);
    } catch {
      return null;
    }
    const wanted = segment.toLowerCase();
    const found = entries.find((entry) => entry === segment || entry.toLowerCase() === wanted);
    if (found === undefined) return null;
    real = join(real, found);
  }
  return pathToUri(real);
}

/**
 * Monaco names a `.tsx` file's language `typescript` (and a `.jsx` file's `javascript`); the server takes that to mean no
 * JSX and reads every tag as a type assertion. LSP has `typescriptreact` and `javascriptreact` for them.
 */
export function reactLanguage(message: unknown): void {
  if (!isObject(message)) return;
  const params = message["params"];
  if (!isObject(params)) return;
  const doc = params["textDocument"];
  if (!isObject(doc)) return;
  const uri = (text(doc["uri"]) ?? "").toLowerCase();
  const react = uri.endsWith(".tsx") ? "typescriptreact" : uri.endsWith(".jsx") ? "javascriptreact" : null;
  if (react === null) return;
  if (Object.hasOwn(doc, "languageId")) {
    (doc as Record<string, unknown>)["languageId"] = react;
  }
}

function hexByte(a: number, b: number): number | null {
  const digit = (code: number): number => {
    if (code >= 0x30 && code <= 0x39) return code - 0x30;
    if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
    if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
    return -1;
  };
  const hi = digit(a);
  const lo = digit(b);
  return hi < 0 || lo < 0 ? null : (hi << 4) | lo;
}

/** Percent-decodes a URI except `#`, `?` and `%` themselves, which the client's form keeps encoded. */
export function decodeUri(uri: string): string {
  const bytes = Buffer.from(uri, "utf8");
  const out = Buffer.allocUnsafe(bytes.length);
  let write = 0;
  let at = 0;
  while (at < bytes.length) {
    const decoded = at + 2 < bytes.length && bytes[at] === 0x25 ? hexByte(bytes[at + 1]!, bytes[at + 2]!) : null;
    if (decoded !== null && decoded !== 0x23 && decoded !== 0x3f && decoded !== 0x25) {
      out[write++] = decoded;
      at += 3;
    } else {
      out[write++] = bytes[at]!;
      at += 1;
    }
  }
  try {
    return UTF8_STRICT.decode(out.subarray(0, write));
  } catch {
    return uri;
  }
}

/**
 * The server writes `file:///c%3A/a%20b.ts`; Monaco's client keys its documents by `file:///c:/a b.ts` and only
 * lowercases what comes back, so an encoded URI matches no document and its diagnostics land nowhere. Every `file:`
 * URI in a server message, as a value or as a key (a workspace edit's `changes`), is decoded to the client's form.
 */
export function decodeFileUris(value: unknown): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      if (typeof item === "string" && item.startsWith("file:")) value[i] = decodeUri(item);
      else decodeFileUris(item);
    }
    return;
  }
  if (!isObject(value)) return;
  const record = value as Record<string, unknown>;
  const fileKeys = Object.keys(record).filter((key) => key.startsWith("file:"));
  for (const key of fileKeys) {
    const entry = record[key];
    delete record[key];
    record[decodeUri(key)] = entry;
  }
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (typeof entry === "string" && entry.startsWith("file:")) record[key] = decodeUri(entry);
    else decodeFileUris(entry);
  }
}
