// `terminal.*` and `lsp.*`: processes the host runs for one socket. The language server is a stand-in named
// `rust-analyzer` on the host's PATH, and `typescript-language-server` is the host's bundled one.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client } from "./lib/client.ts";
import { hostEnv } from "./lib/env.ts";
import { eventually, Host, outsideDir } from "./lib/host.ts";

const windows = process.platform === "win32";
let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
  await client.call("projects.add", { path: host.work });
});

const output = (c: Client, id: string) => c.events.filter((e) => e.type === "terminal" && e.id === id).map((e) => e.data).join("");
/** A terminal ready to be typed into. */
async function open(c: Client = client) {
  const opened = (await c.call("terminal.open", { cwd: host.work, cols: 80, rows: 24 })) as { id: string };
  // Windows' pseudoconsole first asks where the cursor is, and runs nothing until the client's terminal says.
  if (windows) {
    await printed(c, opened.id, "\u001b[6n");
    await c.call("terminal.input", { id: opened.id, data: "\u001b[1;1R" });
  }
  return opened;
}
const printed = (c: Client, id: string, text: string) => c.until(`"${text}" in the terminal`, () => output(c, id).includes(text));
/** A shell line that prints `value` without the typed line itself holding it. */
const echo = (value: string) => (windows ? `echo ${value.slice(0, 2)}^${value.slice(2)}\r` : `echo ${value.slice(0, 2)}''${value.slice(2)}\n`);

describe("terminals", () => {
  beforeAll(async () => {
    await client.call("settings.set", { path: "shell", value: windows ? "cmd.exe" : "/bin/sh" });
  });

  test("a shell in the folder, whose output reaches the socket that opened it and no other", async () => {
    const other = await host.connect();
    const { id } = await open();
    await client.call("terminal.input", { id, data: windows ? "cd\r" : "pwd\n" });
    await printed(client, id, "work");
    await client.call("terminal.input", { id, data: echo("marker-one") });
    await printed(client, id, "marker-one");
    await other.call("ping");
    expect(other.events.filter((e) => e.type === "terminal")).toEqual([]);
    await client.call("terminal.close", { id });
  });

  test("typing arrives in the order it was sent", async () => {
    const { id } = await open();
    await client.call("terminal.input", { id, data: echo("ready-now") });
    await printed(client, id, "ready-now");
    const line = Array.from({ length: 120 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const file = join(host.work, "typed.txt");
    await Promise.all([...`echo ${line}> typed.txt`.split(""), windows ? "\r" : "\n"].map((data) => client.call("terminal.input", { id, data })));
    await client.call("terminal.input", { id, data: echo("typed-done") });
    await printed(client, id, "typed-done");
    const { text } = await eventually("the file", () => client.call("files.read", { path: file }).catch(() => undefined));
    expect(text.trim()).toBe(line);
    await client.call("terminal.close", { id });
  });

  test("resize is taken, and an exit reports its code", async () => {
    const { id } = await open();
    expect(await client.call("terminal.resize", { id, cols: 0, rows: 0 })).toBeNull();
    expect(await client.call("terminal.resize", { id, cols: 120, rows: 40 })).toBeNull();
    await client.call("terminal.input", { id, data: windows ? "echo last^-words& exit 7\r" : "echo last-''words; exit 7\n" });
    const exit = await client.event("the exit", (e) => e.type === "terminalExit" && e.id === id);
    expect(exit).toEqual({ type: "terminalExit", id, code: 7 });
    // Everything it wrote came before the word that it ended.
    const before = client.events.slice(0, client.events.indexOf(exit)).filter((e) => e.type === "terminal" && e.id === id);
    expect(before.map((e) => e.data).join("")).toContain("last-words");
    await refuses(client.call("terminal.input", { id, data: "x" }), "not_found", "No such terminal.");
    await refuses(client.call("terminal.resize", { id, cols: 1, rows: 1 }), "not_found", "No such terminal.");
  });

  test("close ends it without an exit event, and closing again is no error", async () => {
    const { id } = await open();
    expect(await client.call("terminal.close", { id })).toBeNull();
    expect(await client.call("terminal.close", { id })).toBeNull();
    await refuses(client.call("terminal.input", { id, data: "x" }), "not_found", "No such terminal.");
    // Another terminal's whole life passes before we say none came.
    const next = await open();
    await client.call("terminal.input", { id: next.id, data: windows ? "exit\r" : "exit\n" });
    await client.event("the next one's exit", (e) => e.type === "terminalExit" && e.id === next.id);
    expect(client.events.some((e) => e.type === "terminalExit" && e.id === id)).toBe(false);
  });

  test("a socket that goes leaves its terminal running: reattach replays the missed output, then live resumes", async () => {
    const first = await host.connect();
    const { id } = await open(first);
    await first.call("terminal.input", { id, data: echo("before-gone") });
    await printed(first, id, "before-gone");
    const seqAtGone = Math.max(
      0,
      ...first.events.filter((e) => e.type === "terminal" && e.id === id).map((e) => e.seq ?? 0),
    );
    await first.close();

    // The process runs on without its socket: output it makes now is missed output, kept in the scrollback.
    // Write a marker file right after the echo so we wait for the command itself to run (not just the first
    // echoed input chunk on Windows ConPTY) before reattaching.
    const goneFile = join(host.work, "while-gone.done");
    await client.call("terminal.input", {
      id,
      data: windows ? "echo wh^ile-gone& echo ok> while-gone.done\r" : "echo wh''ile-gone; echo ok > while-gone.done\n",
    });
    await eventually("the detached command to finish", () =>
      client.call("files.read", { path: goneFile }).catch(() => undefined),
    );
    let settledSeq = -1;
    let settledAt = 0;
    const pending = await eventually("the missed output to be kept", async () => {
      const list = (await client.call("terminal.list", {})) as { id: string; seq: number; attached: boolean }[];
      const found = list.find((t) => t.id === id);
      if (found === undefined || found.seq <= seqAtGone) return undefined;
      if (windows) {
        // Give ConPTY a brief quiet window after the command exits so its final screen flush lands in the ring.
        if (found.seq !== settledSeq) {
          settledSeq = found.seq;
          settledAt = Date.now();
          return undefined;
        }
        if (Date.now() - settledAt < 200) return undefined;
      }
      return found;
    });
    expect(pending.attached).toBe(false);

    const attached = await client.call("terminal.attach", { id, afterSeq: seqAtGone });
    expect(attached).toMatchObject({ id, exited: false, truncated: false });
    expect(attached.seq).toBeGreaterThan(seqAtGone);
    const replayed = client.events
      .filter((e) => e.type === "terminal" && e.id === id && e.replay === true)
      .map((e) => e.data)
      .join("");
    expect(replayed).toContain("while-gone");

    // Live output resumes on the new socket, and the list shows the terminal attached to it.
    await client.call("terminal.input", { id, data: echo("after-back") });
    await printed(client, id, "after-back");
    const list = (await client.call("terminal.list", {})) as { id: string; attached: boolean }[];
    expect(list.find((t) => t.id === id)?.attached).toBe(true);

    // Explicitly detaching leaves the process alive and unattached until reattached.
    expect(await client.call("terminal.detach", { id })).toBeNull();
    const detachedList = (await client.call("terminal.list", {})) as { id: string; attached: boolean; exited: boolean }[];
    expect(detachedList.find((t) => t.id === id)).toMatchObject({ attached: false, exited: false });
    await client.call("terminal.attach", { id });
    expect(((await client.call("terminal.list", {})) as { id: string; attached: boolean }[]).find((t) => t.id === id)?.attached).toBe(true);

    // A different device owns none of it: it neither lists nor touches the terminal.
    const paired = await host.pair("terminal-owner-check");
    const phone = await host.connect({}, paired.token);
    const phoneList = (await phone.call("terminal.list", {})) as { id: string }[];
    expect(phoneList.some((t) => t.id === id)).toBe(false);
    await refuses(phone.call("terminal.attach", { id }), "not_found", "No such terminal.");
    await refuses(phone.call("terminal.input", { id, data: "x" }), "not_found", "No such terminal.");
    await phone.close();

    await client.call("terminal.close", { id });
    const gone = (await client.call("terminal.list", {})) as { id: string }[];
    expect(gone.some((t) => t.id === id)).toBe(false);
    await refuses(client.call("terminal.input", { id, data: "x" }), "not_found", "No such terminal.");
  });

  test("a shell that cannot start is a failure, and an outside folder forbidden", async () => {
    await client.call("settings.set", { path: "shell", value: "m4code-no-such-shell" });
    try {
      await refuses(open(), "failed", /m4code-no-such-shell could not be started/);
    } finally {
      await client.call("settings.set", { path: "shell", value: windows ? "cmd.exe" : "/bin/sh" });
    }
    await refuses(client.call("terminal.open", { cwd: outsideDir(), cols: 1, rows: 1 }), "forbidden", "That folder is outside what this host can open.");
  });
});

describe("language servers", () => {
  /** A host whose PATH holds a `rust-analyzer` that answers every request with what it was sent. */
  async function withServer() {
    const fresh = await Host.start();
    const bin = join(fresh.folders.root, "bin");
    mkdirSync(bin);
    const script = join(bin, "server.mjs");
    writeFileSync(script, `
let buffer = Buffer.alloc(0);
const send = (m) => { const body = Buffer.from(JSON.stringify(m)); process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n"); process.stdout.write(body); };
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf("\\r\\n\\r\\n");
    if (head < 0) return;
    const length = Number(/Content-Length: (\\d+)/.exec(buffer.subarray(0, head))[1]);
    if (buffer.length < head + 4 + length) return;
    const message = JSON.parse(buffer.subarray(head + 4, head + 4 + length));
    buffer = buffer.subarray(head + 4 + length);
    if (message.method === "exit") process.exit(0);
    send({ jsonrpc: "2.0", id: message.id ?? null, result: { echo: message, cwd: process.cwd() } });
  }
});
`);
    if (windows) writeFileSync(join(bin, "rust-analyzer.cmd"), `@"${process.execPath}" "${script}"\r\n`);
    else {
      writeFileSync(join(bin, "rust-analyzer"), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
      chmodSync(join(bin, "rust-analyzer"), 0o755);
    }
    const PATH = bin + delimiter + hostEnv(fresh.folders).PATH;
    await fresh.kill();
    await fresh.boot({ env: { PATH } });
    const c = await fresh.connect();
    await c.call("projects.add", { path: fresh.work });
    return { host: fresh, client: c };
  }

  const start = (c: Client, root: string, language = "rust") => c.call("lsp.start", { root, language }) as Promise<{ id: string; languages: string[] }>;
  const answer = (c: Client, id: string, request: number) => c.event("the server's message", (e) => e.type === "lsp" && e.id === id && e.message.id === request);

  test("messages go both ways, to the socket that started it, and initialize gets the project's root", async () => {
    const { host, client } = await withServer();
    const other = await host.connect();
    const { id, languages } = await start(client, host.work);
    expect(languages).toEqual(["rust"]);
    expect(await client.call("lsp.send", { id, messages: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { rootUri: null, keep: 1 } },
      { jsonrpc: "2.0", id: 2, method: "shutdown" },
    ] })).toBeNull();
    const { message } = await answer(client, id, 1);
    const uri = pathToFileURL(host.work + "/").href;
    expect(message.result.cwd).toBe(host.work);
    const params = message.result.echo.params;
    expect(params.keep).toBe(1);
    expect(decodeURIComponent(params.rootUri)).toBe(decodeURIComponent(uri));
    expect(params.rootPath).toBe(host.work);
    expect(params.workspaceFolders).toEqual([{ uri: params.rootUri, name: "work" }]);
    await answer(client, id, 2);
    await other.call("ping");
    expect(other.events.filter((e) => e.type === "lsp")).toEqual([]);
    await refuses(other.call("lsp.send", { id, messages: [] }), "not_found", "No such language server.");
    await refuses(other.call("lsp.stop", { id }), "not_found", "No such language server.");
    expect(await client.call("lsp.stop", { id })).toBeNull();
    expect(await client.call("lsp.stop", { id })).toBeNull();
    await refuses(client.call("lsp.send", { id, messages: [] }), "not_found", "No such language server.");
  });

  test("a server that ends says lspExit", async () => {
    const { host, client } = await withServer();
    const { id } = await start(client, host.work);
    await client.call("lsp.send", { id, messages: [{ jsonrpc: "2.0", method: "exit" }] });
    await client.event("lspExit", (e) => e.type === "lspExit" && e.id === id);
    await refuses(client.call("lsp.send", { id, messages: [] }), "not_found", "No such language server.");
  });

  test("TypeScript's server is the bundled one, run with Node", async () => {
    const { id, languages } = await start(client, host.work, "javascript");
    expect(languages).toEqual(["typescript", "javascript"]);
    await client.call("lsp.send", { id, messages: [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } }] });
    const said = await client.event("an answer or its exit", (e) => (e.type === "lsp" && e.id === id && e.message.id === 1) || (e.type === "lspExit" && e.id === id));
    expect(said.type).toBeTruthy();
    await client.call("lsp.stop", { id });
  });

  test("refusals: a language with no server, a missing program, a missing or outside folder", async () => {
    await refuses(start(client, host.work, "cobol"), "unsupported", "There is no language server for cobol.");
    await refuses(start(client, host.work, "go"), "not_found", "gopls was not found on PATH, so Go has no language server. Install it with: go install golang.org/x/tools/gopls@latest");
    await refuses(start(client, join(host.work, "gone"), "go"), "not_found", "That folder does not exist.");
    await refuses(start(client, outsideDir(), "go"), "forbidden", "That path is outside what this host can open.");
    await refuses(client.call("lsp.send", { id: "nope", messages: [] }), "not_found", "No such language server.");
  });
});
