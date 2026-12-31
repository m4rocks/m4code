import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { charCount } from "../base/text.ts";
import type { Access } from "../files/access.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { processRunning } from "../platform/process.ts";
import {
  formatDefinitions,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatReferences,
  formatWorkspaceSymbols,
  MAX_OUTPUT_CHARS,
  oneBasedPos,
  truncateOutput,
} from "./format.ts";
import { pathToUri } from "./framing.ts";
import {
  createLspPool,
  hasAvailableServer,
  IDLE_TTL_MS,
  type LspPoolHost,
  type LspProject,
  type LspThread,
  normalizeUriKey,
  resolveInWorkspace,
  serverRootFor,
  startPoolClient,
} from "./pool.ts";
import { specForPath } from "./specs.ts";

const temps: string[] = [];
const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-lsp-pool-")));
  temps.push(dir);
  return dir;
}

const inScope = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<{ value: A; scope: Scope.Closeable }> => {
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  return { value: await Effect.runPromise(Scope.provide(effect, scope)), scope };
};

const accessFor = (roots: readonly string[]): Access => ({
  allows: (path) => roots.some((root) => isSameOrUnder(path, root)),
  roots: () => roots,
});

const FAKE_LSP_SCRIPT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdin, stdout, pid } from "node:process";
let buf = Buffer.alloc(0);
let openCount = 0, changeCount = 0, closeCount = 0, cfgAnswered = 0, pendingHoverId = null;
let lastText = "";
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  stdout.write(body);
}
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString("ascii"));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    if (!msg.method && msg.id === 2) {
      if (Array.isArray(msg.result) && msg.result.length === 2) cfgAnswered++;
      if (pendingHoverId !== null) {
        const hid = pendingHoverId;
        pendingHoverId = null;
        send({ jsonrpc: "2.0", id: hid, result: { contents: { kind: "plaintext", value: "open=" + openCount + " change=" + changeCount + " cfg=" + cfgAnswered } } });
      }
      continue;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {}, pid } });
    } else if (msg.method === "textDocument/didOpen") {
      openCount++;
      lastText = msg.params.textDocument.text;
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 2, message: "opened:" + openCount }] }
      });
    } else if (msg.method === "textDocument/didChange") {
      changeCount++;
      lastText = msg.params.contentChanges?.[0]?.text ?? lastText;
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: "changed:" + changeCount }] }
      });
    } else if (msg.method === "textDocument/didClose") {
      closeCount++;
    } else if (msg.method === "custom/state") {
      send({ jsonrpc: "2.0", id: msg.id, result: { openCount, changeCount, closeCount, lastText } });
    } else if (msg.method === "textDocument/hover") {
      // Emit a server-to-client request with colliding id=2 BEFORE answering hover!
      pendingHoverId = msg.id;
      send({ jsonrpc: "2.0", id: 2, method: "workspace/configuration", params: { items: [{ section: "ts" }, { section: "js" }] } });
    } else if (msg.method === "textDocument/definition") {
      send({ jsonrpc: "2.0", id: msg.id, result: [{ targetUri: msg.params.textDocument.uri, targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }] });
    } else if (msg.method === "textDocument/references") {
      send({ jsonrpc: "2.0", id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }] });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [{ name: "greet", kind: 12, selectionRange: { start: { line: 0, character: 0 } } }] });
    } else if (msg.method === "workspace/symbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [{ name: "greet", kind: 12, location: { uri: "file:///x.ts", range: { start: { line: 0, character: 0 } } } }] });
    } else if (msg.method === "textDocument/diagnostic") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
    } else if (msg.method === "custom/fail") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "boom" } });
    } else if (msg.method === "custom/hang") {
      // Never answer so timeout triggers. The file tells the test the request has arrived.
      writeFileSync(join(import.meta.dirname, "hang"), "");
    } else if (msg.method === "custom/die") {
      process.exit(1);
    }
  }
});
`;

describe("LSP workspace guards, root markers, and formatters", () => {
  it("workspace guard rejects path escape and untrusted worktrees", async () => {
    const dir = tempDir();
    const data = join(dir, "data");
    const repo = join(dir, "repo");
    const outside = join(dir, "secret.rs");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "main.rs"), "fn main() {}\n");
    writeFileSync(outside, "secret");

    const projects: LspProject[] = [{ id: "p1", path: repo, trusted: true }];
    const host: LspPoolHost = {
      dataDir: data,
      access: accessFor([data, repo]),
      projects: () => projects,
      thread: () => null,
    };

    const ok = await Effect.runPromise(resolveInWorkspace(host, repo, "p1", "main.rs"));
    expect(ok[1]).toBe(join(realpathSync.native(repo), "main.rs"));

    const escaped = await Effect.runPromise(Effect.flip(resolveInWorkspace(host, repo, "p1", "../secret.rs")));
    expect(escaped.message).toBe("Path escapes the session workspace: ../secret.rs");

    // Linked worktrees live under host.data outside the repository path and inherit trust via projectId.
    const wt = join(data, "worktrees", "wt1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "lib.rs"), "pub fn f() {}\n");
    expect(await Effect.runPromise(resolveInWorkspace(host, wt, "p1", "lib.rs"))).toBeDefined();

    const untrusted = await Effect.runPromise(Effect.flip(resolveInWorkspace(host, wt, null, "lib.rs")));
    expect(untrusted.message).toBe("Language server tools only run inside trusted projects.");

    const missing = await Effect.runPromise(Effect.flip(resolveInWorkspace(host, repo, "p1", "nope.rs")));
    expect(missing.message).toBe("File not found: nope.rs");

    const notFile = await Effect.runPromise(Effect.flip(resolveInWorkspace(host, repo, "p1", ".")));
    expect(notFile.message).toBe("Not a file: .");
  });

  it("root markers resolve nested project roots generically", () => {
    const dir = tempDir();
    const nested = join(dir, "backend");
    mkdirSync(join(nested, "src"), { recursive: true });
    writeFileSync(join(nested, "Cargo.toml"), '[package]\nname = "x"\n');
    const file = join(nested, "src", "lib.rs");
    writeFileSync(file, "");
    const hit = specForPath(file)!;
    expect([hit[0].name, hit[1]]).toEqual(["Rust", "rust"]);
    expect(serverRootFor(dir, hit[0], file)).toBe(nested);
  });

  it("formatters produce compact bounded output", () => {
    const diags = [{ range: { start: { line: 9, character: 4 } }, severity: 1, message: "mismatched\ntypes" }];
    const out = formatDiagnostics("src/lib.rs", diags);
    expect(out).toContain("src/lib.rs:10:5 [error] mismatched types");
    expect(formatDiagnostics("src/lib.rs", [])).toBe("src/lib.rs: 0 diagnostics.");

    const many = Array.from({ length: 65 }, (_, i) => ({
      range: { start: { line: i, character: 0 } },
      severity: (i % 4) + 1,
      message: `m${i}`,
    }));
    const capped = formatDiagnostics("a.ts", many);
    expect(capped).toContain("… and 5 more");
    expect(capped).toContain("[warning]");
    expect(capped).toContain("[info]");
    expect(capped).toContain("[hint]");

    const syms = [{ name: "route", kind: 12, selectionRange: { start: { line: 41, character: 0 } } }];
    expect(formatDocumentSymbols("src/lib.rs", syms)).toContain("- fn route (L42)");
    expect(formatDocumentSymbols("src/lib.rs", [])).toBe("src/lib.rs: no symbols reported.");
    expect(formatWorkspaceSymbols(tempDir(), [])).toBe("No matching symbols.");
    expect(formatDefinitions(tempDir(), [])).toBe("No definition found.");
    expect(formatReferences(tempDir(), [], 30)).toBe("No references found.");
    expect(formatHover({})).toBe("No hover information at this position.");
    expect(formatHover({ contents: ["a", { value: "b" }] })).toBe("a\n\nb");

    // Truncation counts Unicode code points (emoji = 1 char), matching Rust `.chars().count()`.
    const huge = "😀".repeat(MAX_OUTPUT_CHARS + 500);
    const cut = truncateOutput(huge);
    expect(cut).toContain(`… [truncated to ${MAX_OUTPUT_CHARS} chars]`);
    expect(charCount(cut)).toBeLessThan(MAX_OUTPUT_CHARS + 64);

    expect(oneBasedPos({ line: 1, column: 3 })).toEqual([0, 2]);
    expect(oneBasedPos({ line: 5 })).toEqual([4, 0]);
    expect(oneBasedPos({ line: 0 })).toBeNull();
  });

  it("detects available servers from root markers, subdirs, or source files", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "package.json"), "{}");
    const onlyNode = (name: string) => Effect.succeed(name === "node" ? process.execPath : null);
    expect(await Effect.runPromise(hasAvailableServer(dir, onlyNode))).toBe(true);
    expect(await Effect.runPromise(hasAvailableServer(dir, () => Effect.succeed(null)))).toBe(false);
  });
});

describe("LSP pool client and MCP tools", () => {
  it("handles server requests, syncs disk, waits for fresh diagnostics, runs tools, and reaps idle", async () => {
    const dir = tempDir();
    const script = join(dir, "fake-lsp.mjs");
    const file = join(dir, "sample.ts");
    writeFileSync(file, "export function greet() { return 1; }\n");
    writeFileSync(script, FAKE_LSP_SCRIPT);

    const { value: client } = await inScope(startPoolClient("Fake", dir, process.execPath, [script], 60_000));
    const sync1 = await Effect.runPromise(client.syncFile(file, "typescript"));
    expect(sync1.changed).toBe(true);
    const diags1 = await Effect.runPromise(client.waitFreshDiagnostics(sync1.uri, sync1.beforeGen));
    expect((diags1?.[0] as { message: string } | undefined)?.message).toBe("opened:1");

    const sync2 = await Effect.runPromise(client.syncFile(file, "typescript"));
    expect(sync2.changed).toBe(false);

    writeFileSync(file, "export function greet() { return 42; }\n// modified\n");
    const sync3 = await Effect.runPromise(client.syncFile(file, "typescript"));
    expect(sync3.changed).toBe(true);
    const diags3 = await Effect.runPromise(client.waitFreshDiagnostics(sync3.uri, sync3.beforeGen));
    expect((diags3?.[0] as { message: string } | undefined)?.message).toBe("changed:1");

    // Client request id=2 collides with the server's workspace/configuration id=2 — must NOT collide!
    const hover = await Effect.runPromise(
      client.request("textDocument/hover", { textDocument: { uri: sync1.uri }, position: { line: 0, character: 0 } }, 30_000),
    );
    expect(formatHover(hover)).toBe("open=1 change=1 cfg=1");

    // Server error response formats with server name.
    const rpcErr = await Effect.runPromise(Effect.flip(client.request("custom/fail", {}, 30_000)));
    expect(rpcErr.message).toBe("Fake returned an error: boom");

    // Test pool.tool end-to-end across all 5 tools + idle reaping + Scope cleanup.
    const data = join(dir, "data");
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), "{}");
    writeFileSync(join(repo, "app.ts"), "export function greet() { return 1; }\n");

    const threads: Record<string, LspThread> = { t1: { cwd: repo, projectId: "p1" } };
    const host: LspPoolHost = {
      dataDir: data,
      access: accessFor([data, repo]),
      projects: () => [{ id: "p1", path: repo, trusted: true }],
      thread: (id) => threads[id] ?? null,
      resolveCommand: () => Effect.succeed([process.execPath, [script]] as const),
      loginPath: Effect.succeed({}),
    };

    const { value: pool, scope: poolScope } = await inScope(createLspPool(host));
    expect(await Effect.runPromise(pool.tool("t1", "lsp_diagnostics", { path: "app.ts" }))).toContain("app.ts:1:1 [warning] opened:1");
    expect(await Effect.runPromise(pool.tool("t1", "lsp_definition", { path: "app.ts", line: 1, column: 1 }))).toContain("app.ts:1-1");
    expect(await Effect.runPromise(pool.tool("t1", "lsp_references", { path: "app.ts", line: 1, column: 1, limit: 5 }))).toContain(
      "1 references (showing up to 5):",
    );
    expect(await Effect.runPromise(pool.tool("t1", "lsp_symbols", { path: "app.ts" }))).toContain("- fn greet (L1)");
    expect(await Effect.runPromise(pool.tool("t1", "lsp_symbols", { query: "greet", language: "typescript" }))).toContain("- fn greet ·");
    expect(await Effect.runPromise(pool.tool("t1", "lsp_hover", { path: "app.ts", line: 1, column: 1 }))).toBe("open=1 change=0 cfg=1");

    // Unknown session, unknown tool, missing args refusals.
    expect((await Effect.runPromise(Effect.flip(pool.tool("missing", "lsp_hover", {})))).message).toBe("m4code doesn't know this session.");
    expect((await Effect.runPromise(Effect.flip(pool.tool("t1", "lsp_bad", {})))).message).toBe("m4code has no LSP tool lsp_bad.");
    expect((await Effect.runPromise(Effect.flip(pool.tool("t1", "lsp_symbols", {})))).message).toBe(
      "Pass either `path` (file outline) or `query` (workspace symbol search).",
    );
    expect((await Effect.runPromise(Effect.flip(pool.tool("t1", "lsp_hover", { path: "app.ts", line: 0 })))).message).toBe(
      "Pass a 1-based `line`.",
    );

    const pid = pool.pids()[0]!;
    expect(processRunning(pid)).toBe(true);

    // Reap idle with 0ms maxIdle (after bumping clock by 1ms) kills the process.
    expect(await Effect.runPromise(pool.reapIdle(0))).toBe(1);
    expect(pool.pids()).toEqual([]);
    await expect.poll(() => processRunning(pid), { timeout: 20_000, interval: 20 }).toBe(false);

    // Start again and verify closing the pool's Scope kills the pooled server process.
    await Effect.runPromise(pool.tool("t1", "lsp_hover", { path: "app.ts", line: 1, column: 1 }));
    const pid2 = pool.pids()[0]!;
    expect(processRunning(pid2)).toBe(true);
    await Effect.runPromise(Scope.close(poolScope, Exit.void));
    await expect.poll(() => processRunning(pid2), { timeout: 20_000, interval: 20 }).toBe(false);
  }, 90_000);

  it.skipIf(process.platform === "win32")("serializes overlapping syncs so older text never follows newer", async () => {
    const dir = tempDir();
    const script = join(dir, "fake-lsp.mjs");
    writeFileSync(script, FAKE_LSP_SCRIPT);
    const file = join(dir, "race.ts");
    execFileSync("mkfifo", [file]);
    const { value: client } = await inScope(startPoolClient("Fake", dir, process.execPath, [script], 60_000));
    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(client.syncFile(file, "typescript"));
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
        const writer = openSync(file, "w");
        rmSync(file);
        writeFileSync(file, "NEW");
        const second = yield* Effect.forkChild(client.syncFile(file, "typescript"));
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
        writeSync(writer, "OLD");
        closeSync(writer);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        return (yield* client.request("custom/state", {}, 30_000)) as { readonly lastText: string };
      }),
    );
    expect(state.lastText).toBe("NEW");
  }, 30_000);

  it("refuses files too large for the language server and closes one already open", async () => {
    const dir = tempDir();
    const script = join(dir, "fake-lsp.mjs");
    writeFileSync(script, FAKE_LSP_SCRIPT);
    const file = join(dir, "sample.ts");
    writeFileSync(file, "export const a = 1;\n");
    const { value: client } = await inScope(startPoolClient("Fake", dir, process.execPath, [script], 60_000));
    expect((await Effect.runPromise(client.syncFile(file, "typescript"))).changed).toBe(true);
    writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1));
    const error = await Effect.runPromise(Effect.flip(client.syncFile(file, "typescript")));
    expect(error.message).toContain("too large for the language server");
    const state = await Effect.runPromise(
      client.request("custom/state", {}, 30_000),
    ) as { readonly closeCount: number };
    expect(state.closeCount).toBe(1);
    const fresh = join(dir, "fresh.ts");
    writeFileSync(fresh, Buffer.alloc(5 * 1024 * 1024 + 1));
    const freshError = await Effect.runPromise(Effect.flip(client.syncFile(fresh, "typescript")));
    expect(freshError.message).toContain("too large for the language server");
    const after = await Effect.runPromise(
      client.request("custom/state", {}, 30_000),
    ) as { readonly closeCount: number };
    expect(after.closeCount).toBe(1);
  });

  it.skipIf(process.platform === "win32")("resolves URI keys again when a missing file appears under a symlink", () => {
    const dir = tempDir();
    const real = join(dir, "real");
    const link = join(dir, "link");
    mkdirSync(real);
    symlinkSync(real, link, "dir");
    const uri = pathToUri(join(link, "file.ts"))!;
    expect(normalizeUriKey(uri)).toBe(join(link, "file.ts"));
    writeFileSync(join(real, "file.ts"), "x");
    expect(normalizeUriKey(uri)).toBe(join(real, "file.ts"));
  });

  it("reports server exit mid-request and timeout via TestClock", async () => {
    const dir = tempDir();
    const script = join(dir, "fake-lsp.mjs");
    writeFileSync(script, FAKE_LSP_SCRIPT);

    const { value: client } = await inScope(startPoolClient("Fake", dir, process.execPath, [script], 60_000));
    const exitErr = await Effect.runPromise(Effect.flip(client.request("custom/die", {}, 30_000)));
    expect(exitErr.message).toBe("The Fake language server exited while answering custom/die.");

    // Timeout tested deterministically with TestClock. Wait for the request to reach the server and keep moving the clock
    // until the client's timeout fires, so it does not matter whether it registered before or after the clock moved.
    const marker = join(dir, "hang");
    const timedOut = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const slow = yield* startPoolClient("Fake", dir, process.execPath, [script], 60_000);
          const fiber = yield* Effect.forkChild(Effect.flip(slow.request("custom/hang", {}, 6_000)));
          while (!existsSync(marker)) yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
          while (fiber.pollUnsafe() === undefined) {
            yield* TestClock.adjust("6 seconds");
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
          }
          return yield* Fiber.join(fiber);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(timedOut.message).toBe("The Fake language server is still indexing or timed out on custom/hang; fall back to file search.");

    // Idle reap respects IDLE_TTL_MS via TestClock.
    const reaped = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const data = join(dir, "data2");
          const repo = join(dir, "repo2");
          mkdirSync(repo, { recursive: true });
          writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
          const host: LspPoolHost = {
            dataDir: data,
            access: accessFor([data, repo]),
            projects: () => [{ id: "p1", path: repo, trusted: true }],
            thread: () => ({ cwd: repo, projectId: "p1" }),
            resolveCommand: () => Effect.succeed([process.execPath, [script]] as const),
            loginPath: Effect.succeed({}),
          };
          const pool = yield* createLspPool(host);
          yield* pool.tool("t1", "lsp_hover", { path: "a.ts", line: 1, column: 1 });
          const early = yield* pool.reapIdle(IDLE_TTL_MS);
          yield* TestClock.adjust(`${IDLE_TTL_MS + 1} millis`);
          const late = yield* pool.reapIdle(IDLE_TTL_MS);
          return [early, late] as const;
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(reaped).toEqual([0, 1]);
  }, 90_000);

  it("reports still-computing when push diagnostics time out via TestClock", async () => {
    const dir = tempDir();
    const silentScript = join(dir, "silent-lsp.mjs");
    const marker = join(dir, "diagnostic");
    writeFileSync(
      silentScript,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  stdout.write(body);
}
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString("ascii"));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    else if (msg.method === "textDocument/diagnostic") {
      writeFileSync(join(import.meta.dirname, "diagnostic"), "");
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
    }
  }
});`,
    );
    const data = join(dir, "data");
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
    const host: LspPoolHost = {
      dataDir: data,
      access: accessFor([data, repo]),
      projects: () => [{ id: "p1", path: repo, trusted: true }],
      thread: () => ({ cwd: repo, projectId: "p1" }),
      resolveCommand: () => Effect.succeed([process.execPath, [silentScript]] as const),
      loginPath: Effect.succeed({}),
    };
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const pool = yield* createLspPool(host);
          // Warm the server before advancing TestClock so the clock adjustment hits waitFreshDiagnostics, not spawn.
          yield* pool.get(repo, specForPath(join(repo, "a.ts"))![0]);
          const fiber = yield* Effect.forkChild(pool.tool("t1", "lsp_diagnostics", { path: "a.ts" }));
          // Wait until the fake server has the query, then keep advancing the clock until the tool's wait times out.
          while (!existsSync(marker)) yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
          while (fiber.pollUnsafe() === undefined) {
            yield* TestClock.adjust("2 seconds");
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
          }
          return yield* Fiber.join(fiber);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result).toBe("a.ts: diagnostics are still being computed by TypeScript (try again shortly or run a check).");
  }, 90_000);

  it("formats workspace definitions and references with file snippets", () => {
    const dir = tempDir();
    const file = join(dir, "mod.ts");
    writeFileSync(file, "const a = 1;\nexport function hello() {\n  return a;\n}\n");
    const uri = pathToUri(file)!;
    const def = formatDefinitions(dir, { uri, range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } } });
    expect(def).toContain("mod.ts:2-4");
    expect(def).toContain("     2 | export function hello() {");

    const refs = formatReferences(dir, [{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }], 10);
    expect(refs).toBe("1 references (showing up to 10):\n- mod.ts:1  const a = 1;");
  });
});
