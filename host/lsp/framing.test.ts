import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createMessageParser,
  decodeFileUris,
  directoryUri,
  frameMessage,
  MAX_MESSAGE,
  pathToUri,
  reactLanguage,
  readMessages,
  rooted,
  trueCaseUri,
} from "./framing.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m4code-lsp-frame-"));
  temps.push(dir);
  return dir;
}

describe("LSP framing", () => {
  it("reads framed messages one after another", async () => {
    const first = '{"jsonrpc":"2.0","id":1,"result":null}';
    const second = '{"jsonrpc":"2.0","method":"x","params":{"s":"é"}}';
    const stream = new PassThrough();
    const received: unknown[] = [];
    let ended = 0;
    readMessages(
      stream,
      (msg) => received.push(msg),
      () => {
        ended++;
      },
    );
    stream.end(
      Buffer.from(
        `Content-Length: ${Buffer.byteLength(first)}\r\n\r\n${first}Content-Type: utf-8\r\nContent-Length: ${Buffer.byteLength(second)}\r\n\r\n${second}`,
        "utf8",
      ),
    );
    await expect.poll(() => ended).toBe(1);
    expect(received).toEqual([
      { jsonrpc: "2.0", id: 1, result: null },
      { jsonrpc: "2.0", method: "x", params: { s: "é" } },
    ]);
  });

  it("handles a header and multi-byte body split across 1-byte chunks", () => {
    const received: unknown[] = [];
    let failed = 0;
    const parser = createMessageParser(
      (msg) => received.push(msg),
      () => {
        failed++;
      },
    );
    const frame = Buffer.concat([
      frameMessage({ jsonrpc: "2.0", id: 1, result: "héllo 😀" }),
      frameMessage({ jsonrpc: "2.0", method: "ping", params: { n: 2 } }),
    ]);
    for (const byte of frame) parser.push(Buffer.from([byte]));
    expect(failed).toBe(0);
    expect(received).toEqual([
      { jsonrpc: "2.0", id: 1, result: "héllo 😀" },
      { jsonrpc: "2.0", method: "ping", params: { n: 2 } },
    ]);
  });

  it("handles several messages in one chunk and a server dying mid-message", async () => {
    const stream = new PassThrough();
    const received: unknown[] = [];
    let ended = 0;
    readMessages(
      stream,
      (msg) => received.push(msg),
      () => {
        ended++;
      },
    );
    const m1 = frameMessage({ id: 1, result: "a" });
    const m2 = frameMessage({ id: 2, result: "b" });
    const truncated = frameMessage({ id: 3, result: "cutoff" }).subarray(0, 26);
    stream.write(Buffer.concat([m1, m2, truncated]));
    stream.end();
    await expect.poll(() => ended).toBe(1);
    expect(received).toEqual([
      { id: 1, result: "a" },
      { id: 2, result: "b" },
    ]);
  });

  it("stops on Content-Length over MAX_MESSAGE, missing header, or malformed JSON", () => {
    const run = (input: string) => {
      const received: unknown[] = [];
      let failed = 0;
      const parser = createMessageParser(
        (msg) => received.push(msg),
        () => {
          failed++;
        },
      );
      parser.push(Buffer.from(input, "utf8"));
      return { received, failed };
    };
    expect(run(`Content-Length: ${MAX_MESSAGE + 1}\r\n\r\n{}`)).toEqual({ received: [], failed: 1 });
    expect(run("Content-Type: application/json\r\n\r\n{}")).toEqual({ received: [], failed: 1 });
    expect(run("Content-Length: nope\r\n\r\n{}")).toEqual({ received: [], failed: 1 });
    expect(run("Content-Length: 3\r\n\r\n{no")).toEqual({ received: [], failed: 1 });
  });
});

describe("LSP URI and message transforms", () => {
  it("a lowercased document uri gets the real file name back", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "Src"));
    writeFileSync(join(dir, "Src", "Main.tsx"), "");
    const real = pathToUri(join(realpathSync.native(dir), "Src", "Main.tsx"))!;
    expect(trueCaseUri(real.toLowerCase())).toBe(real);
    expect(trueCaseUri(real)).toBe(real);
    expect(trueCaseUri("untitled:foo")).toBeNull();
  });

  it("server uris come back in the clients form", () => {
    const message: unknown = {
      params: {
        uri: "file:///c%3A/a%20b/%23x.ts",
        changes: { "file:///c%3A/y.ts": [{ uri: "untitled:%3A" }] },
        kept: "file:///a%3Fb%25c.ts",
        badUtf8: "file:///%FF.ts",
      },
    };
    decodeFileUris(message);
    expect(message).toEqual({
      params: {
        uri: "file:///c:/a b/%23x.ts",
        changes: { "file:///c:/y.ts": [{ uri: "untitled:%3A" }] },
        kept: "file:///a%3Fb%25c.ts",
        badUtf8: "file:///%FF.ts",
      },
    });
  });

  it("a tsx file opens as typescriptreact", () => {
    const tsx: Record<string, unknown> = {
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///a/B.TSX", languageId: "typescript" } },
    };
    reactLanguage(tsx);
    expect((tsx["params"] as { textDocument: { languageId: string } }).textDocument.languageId).toBe("typescriptreact");

    const jsx: Record<string, unknown> = {
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///a/c.jsx", languageId: "javascript" } },
    };
    reactLanguage(jsx);
    expect((jsx["params"] as { textDocument: { languageId: string } }).textDocument.languageId).toBe("javascriptreact");

    const plain: Record<string, unknown> = {
      params: { textDocument: { uri: "file:///a/b.ts", languageId: "typescript" } },
    };
    reactLanguage(plain);
    expect((plain["params"] as { textDocument: { languageId: string } }).textDocument.languageId).toBe("typescript");
  });

  it("initialize is pointed at the project", () => {
    const root = tempDir();
    const message: Record<string, unknown> = {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { rootUri: null, capabilities: {} },
    };
    rooted(message, root);
    const uri = directoryUri(root)!;
    const params = message["params"] as Record<string, unknown>;
    expect(params["rootUri"]).toBe(uri);
    expect(params["rootPath"]).toBe(root);
    expect(params["workspaceFolders"]).toEqual([{ uri, name: root.split(/[\\/]/).at(-1) }]);
    expect(params["capabilities"]).toEqual({});
  });
});
