/** Stand-ins for the agents' programs, and throwaway homes, for the adapter tests. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach } from "vite-plus/test";

export const WINDOWS = process.platform === "win32";

/** A folder for one test file, removed when it is done. */
export function scratch(label: string): (name?: string) => string {
  const root = mkdtempSync(join(tmpdir(), `m4code-${label}-`));
  let next = 0;
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return (name = "d") => {
    const folder = join(root, `${next++}-${name}`);
    mkdirSync(folder, { recursive: true });
    return folder;
  };
}

/** Every variable through which an adapter could find the user's own files, pointed at `home` for each test. */
export function throwawayHome(home: () => string, extra: () => Record<string, string> = () => ({})): void {
  let saved: NodeJS.ProcessEnv = {};
  beforeEach(() => {
    saved = { ...process.env };
    const folder = home();
    Object.assign(process.env, {
      HOME: folder,
      USERPROFILE: folder,
      APPDATA: join(folder, "appdata"),
      LOCALAPPDATA: join(folder, "localappdata"),
      CLAUDE_CONFIG_DIR: join(folder, "claude"),
      CODEX_HOME: join(folder, "codex"),
      VIBE_HOME: join(folder, "vibe"),
      XDG_CONFIG_HOME: join(folder, "config"),
      M4CODE_DATA_DIR: join(folder, "data"),
      ...extra(),
    });
    for (const name of ["CODEX_CONFIG", "OPENCODE_CONFIG_CONTENT", "CLAUDE_CODE_THINKING_DISPLAY", "M4CODE_ACP_SERVER", "VIBE_AGENT_PATHS"]) {
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
}

/** A program that runs `script` under this Node, with its arguments. */
export function fakeProgram(folder: string, name: string, script: string): string {
  const source = join(folder, `${name}.mjs`);
  writeFileSync(source, script);
  const path = join(folder, WINDOWS ? `${name}.cmd` : name);
  writeFileSync(
    path,
    WINDOWS ? `@echo off\r\n"${process.execPath}" "${source}" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${source}' "$@"\n`,
  );
  if (!WINDOWS) chmodSync(path, 0o755);
  return path;
}

/** An agent that answers each request by its method with what `replies` holds, and writes down what it was sent. */
export function scriptedAgent(folder: string, replies: string): { program: string; args: string[]; sent: string } {
  const script = join(folder, "agent.mjs");
  const sent = join(folder, "sent.jsonl");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const counts = {};
const replies = ${replies};
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(sent)}, line + "\\n");
  const message = JSON.parse(line);
  if (message.method === undefined) return;
  const reply = replies[message.method];
  const at = (counts[message.method] = (counts[message.method] ?? -1) + 1);
  const answer = typeof reply === "function" ? reply(message.params, at, say) : reply;
  if (message.id !== undefined && answer !== undefined) say({ id: message.id, ...answer });
});
`,
  );
  return { program: process.execPath, args: [script], sent };
}
