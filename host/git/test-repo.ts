/** Real repositories in temporary folders, for the tests here and beside `files`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { afterAll, vi } from "vite-plus/test";

import { git } from "./exec.ts";

// A test here starts dozens of processes, each tens of milliseconds on Windows.
vi.setConfig({ testTimeout: 60_000 });

const made: string[] = [];

afterAll(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

export function tempDir(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-test-")));
  made.push(folder);
  return folder;
}

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** What an effect that must fail failed with. */
export const refused = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));

export const sh = (cwd: string, ...args: string[]) => run(git(cwd, args));

export async function repo(folder: string = tempDir()): Promise<string> {
  mkdirSync(folder, { recursive: true });
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["config", "core.autocrlf", "false"], ["config", "core.excludesfile", join(folder, ".git", "no-excludes")]]) {
    await sh(folder, ...args);
  }
  return folder;
}

export async function commitAll(folder: string, message: string): Promise<void> {
  await sh(folder, "add", "-A");
  await sh(folder, "commit", "-q", "--allow-empty", "-m", message);
}

export function write(root: string, files: Readonly<Record<string, string | Uint8Array>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}
