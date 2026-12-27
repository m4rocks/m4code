import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Scope } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Access } from "../files/access.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { processRunning } from "../platform/process.ts";
import { directoryUri, pathToUri } from "./framing.ts";
import { createLanguageServers, type LspCaller, type LspEvent, type LspRelayHost } from "./lsp.ts";
import { installBundledScript, SERVERS, specCommand, specForLanguage, specForPath } from "./specs.ts";

const temps: string[] = [];
const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-lsp-relay-")));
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

/** Small scripted Node LSP echo server that reports what it received (including its pid) and exits on `exit`. */
const ECHO_LSP_SCRIPT = `
import { stdin, stdout, pid } from "node:process";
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
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { pid, rootUri: msg.params.rootUri, uri: "file:///c%3A/a%20b.ts" } });
    } else if (msg.method === "textDocument/didOpen") {
      send({ jsonrpc: "2.0", method: "echo/opened", params: msg.params.textDocument });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;

describe("LSP specs and bundled helper install", () => {
  it("each language has one server", () => {
    expect(specForLanguage("javascript")?.name).toBe("TypeScript");
    expect(specForLanguage("rust")?.name).toBe("Rust");
    expect(specForLanguage("plaintext")).toBeNull();
    const seen = new Set<string>();
    for (const spec of SERVERS) {
      for (const language of spec.languages) {
        expect(seen.has(language)).toBe(false);
        seen.add(language);
      }
    }
    expect(specForPath("a/b/Main.TSX")?.[1]).toBe("typescriptreact");
    expect(specForPath("a/.ts")).toBeNull();
  });

  it("installs bundled scripts into content-hashed folders without rewriting identical content", () => {
    const data = tempDir();
    const a = installBundledScript(data, "typescript-language-server", "console.log('a');");
    const b = installBundledScript(data, "typescript-language-server", "console.log('b');");
    expect(a).not.toBe(b);
    expect(readFileSync(a, "utf8")).toBe("console.log('a');");
    expect(readFileSync(b, "utf8")).toBe("console.log('b');");

    const mtime = statSync(a).mtimeMs;
    const again = installBundledScript(data, "typescript-language-server", "console.log('a');");
    expect(again).toBe(a);
    expect(statSync(again).mtimeMs).toBe(mtime);
  });

  it("reports exact not_found messages when node or a server binary is missing", async () => {
    const env = { dataDir: tempDir(), findExecutable: () => Effect.succeed(null) };
    const tsErr = await Effect.runPromise(Effect.flip(specCommand(specForLanguage("typescript")!, env)));
    expect(tsErr).toMatchObject({
      code: "not_found",
      message: "Node.js was not found on PATH, so TypeScript has no language server.",
    });

    const rustErr = await Effect.runPromise(Effect.flip(specCommand(specForLanguage("rust")!, env)));
    expect(rustErr).toMatchObject({
      code: "not_found",
      message: "rust-analyzer was not found on PATH, so Rust has no language server. Install it with: rustup component add rust-analyzer",
    });

    const realTs = await Effect.runPromise(specCommand(specForLanguage("typescript")!, { dataDir: tempDir() }));
    expect(realTs[1][1]).toBe("--stdio");
    const bundled = readFileSync(realTs[1][0]!, "utf8");
    expect(bundled.length).toBeGreaterThan(1000);
    // Every child process forked or shell-spawned by the bundled TypeScript server must hide its Windows console.
    expect(bundled).toMatch(/\.fork\([^)]*\{silent:!0,windowsHide:!0,/);
    expect(bundled).toMatch(/\.fork\)?\("",\[\],\{cwd:[^}]*,windowsHide:!0\}/);
    expect(bundled).toMatch(/\{encoding:"utf8",env:[^,}]+,windowsHide:!0\}/);
    expect(bundled).toMatch(/\{encoding:"utf8",windowsHide:!0\}/);
  });
});

describe("LSP editor relay", () => {
  it("starts, roots initialize, rewrites tsx and true-cases URIs, decodes responses, enforces ownership and cleans up on Scope close", async () => {
    const dir = tempDir();
    const root = join(dir, "repo");
    const data = join(dir, "data");
    mkdirSync(join(root, "Src"), { recursive: true });
    writeFileSync(join(root, "Src", "App.tsx"), "export const x = <div />;\n");
    const script = join(dir, "echo-lsp.mjs");
    writeFileSync(script, ECHO_LSP_SCRIPT);

    const published: Array<{ event: LspEvent; connection: string | null }> = [];
    const host: LspRelayHost = {
      dataDir: data,
      access: accessFor([root, data]),
      publisher: { publishTo: (event, connection) => published.push({ event, connection }) },
      resolveCommand: () => Effect.succeed([process.execPath, [script]] as const),
      loginPath: Effect.succeed({}),
    };

    const { value: relay, scope } = await inScope(createLanguageServers(host));
    const callerA: LspCaller = { connection: "conn-a", isGone: () => false };
    const callerB: LspCaller = { connection: "conn-b", isGone: () => false };

    const started = (await Effect.runPromise(relay.call("lsp.start", { root, language: "typescript" }, callerA))) as {
      id: string;
      languages: string[];
    };
    expect(started.languages).toEqual(["typescript", "javascript"]);

    // Another connection cannot send to or stop callerA's server.
    const wrongSend = await Effect.runPromise(Effect.flip(relay.call("lsp.send", { id: started.id, messages: [] }, callerB)));
    expect(wrongSend).toMatchObject({ code: "not_found", message: "No such language server." });
    const wrongStop = await Effect.runPromise(Effect.flip(relay.call("lsp.stop", { id: started.id }, callerB)));
    expect(wrongStop).toMatchObject({ code: "not_found", message: "No such language server." });

    const realFileUri = pathToUri(join(root, "Src", "App.tsx"))!;
    await Effect.runPromise(
      relay.call(
        "lsp.send",
        {
          id: started.id,
          messages: [
            { jsonrpc: "2.0", id: 1, method: "initialize", params: { rootUri: null, capabilities: {} } },
            {
              jsonrpc: "2.0",
              method: "textDocument/didOpen",
              params: { textDocument: { uri: realFileUri.toLowerCase(), languageId: "typescript", version: 1, text: "" } },
            },
          ],
        },
        callerA,
      ),
    );

    // A real Node child starts and answers asynchronously; on a busy machine that can take longer than a second.
    await expect.poll(() => published.length, { timeout: 20_000, interval: 20 }).toBeGreaterThanOrEqual(2);
    expect(published[0]).toEqual({
      connection: "conn-a",
      event: {
        type: "lsp",
        id: started.id,
        message: {
          jsonrpc: "2.0",
          id: 1,
          result: { pid: expect.any(Number), rootUri: directoryUri(root), uri: "file:///c:/a b.ts" },
        },
      },
    });
    const firstEvent = published[0]!.event;
    if (firstEvent.type !== "lsp") throw new Error("expected lsp event");
    const serverPid = (firstEvent.message as { result: { pid: number } }).result.pid;
    expect(processRunning(serverPid)).toBe(true);

    expect(published[1]).toEqual({
      connection: "conn-a",
      event: {
        type: "lsp",
        id: started.id,
        message: {
          jsonrpc: "2.0",
          method: "echo/opened",
          params: { uri: realFileUri, languageId: "typescriptreact", version: 1, text: "" },
        },
      },
    });

    // Closing the parent Scope kills the server's process tree.
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await expect.poll(() => processRunning(serverPid), { timeout: 20_000, interval: 20 }).toBe(false);
  }, 60_000);

  it("refuses unsupported methods, languages, bad params, missing folders, gone callers, and publishes lspExit on server exit", async () => {
    const dir = tempDir();
    const root = join(dir, "repo");
    const data = join(dir, "data");
    mkdirSync(root, { recursive: true });
    const script = join(dir, "echo-lsp.mjs");
    writeFileSync(script, ECHO_LSP_SCRIPT);

    const published: Array<{ event: LspEvent; connection: string | null }> = [];
    const host: LspRelayHost = {
      dataDir: data,
      access: accessFor([root, data]),
      publisher: { publishTo: (event, connection) => published.push({ event, connection }) },
      resolveCommand: () => Effect.succeed([process.execPath, [script]] as const),
      loginPath: Effect.succeed({}),
    };

    const { value: relay } = await inScope(createLanguageServers(host));

    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.nope", {}, null)))).toMatchObject({
      code: "unsupported",
      message: "lsp.nope is not available.",
    });
    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.start", { root: 123 }, null)))).toMatchObject({
      code: "bad_request",
    });
    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.start", { root, language: "cobol" }, null)))).toMatchObject({
      code: "unsupported",
      message: "There is no language server for cobol.",
    });
    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.start", { root: join(root, "missing"), language: "rust" }, null)))).toMatchObject({
      code: "not_found",
      message: "That folder does not exist.",
    });

    const goneCaller: LspCaller = { connection: "gone", isGone: () => true };
    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.start", { root, language: "rust" }, goneCaller)))).toMatchObject({
      code: "not_found",
      message: "No such language server.",
    });

    // Server exiting emits `lspExit` to the owning connection; stopping an already-ended server is a no-op.
    const caller: LspCaller = { connection: "c1", isGone: () => false };
    const { id } = (await Effect.runPromise(relay.call("lsp.start", { root, language: "rust" }, caller))) as { id: string };
    await Effect.runPromise(relay.call("lsp.send", { id, messages: [{ jsonrpc: "2.0", method: "exit" }] }, caller));
    await expect.poll(() => published.some((p) => p.event.type === "lspExit" && p.event.id === id && p.connection === "c1"), {
      timeout: 20_000,
      interval: 20,
    }).toBe(true);
    expect(await Effect.runPromise(relay.call("lsp.stop", { id }, caller))).toBeNull();

    // closeOf stops every server owned by that connection.
    const second = (await Effect.runPromise(relay.call("lsp.start", { root, language: "rust" }, caller))) as { id: string };
    await Effect.runPromise(relay.closeOf("c1"));
    expect(await Effect.runPromise(Effect.flip(relay.call("lsp.send", { id: second.id, messages: [] }, caller)))).toMatchObject({
      code: "not_found",
      message: "No such language server.",
    });
  }, 60_000);
});
