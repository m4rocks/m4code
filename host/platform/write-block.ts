/**
 * Keeps a program, and everything it starts, from writing outside the folders it is given. The system enforces it, so it
 * holds for shell commands and scripts too, whatever the agent's own permission mode allows: `sandbox-exec` on macOS
 * (`write-block-mac.ts`), Microsoft's MXC on Windows (`write-block-windows.ts`).
 *
 * It is about writes. Reading and the network stay open, except m4code's own credentials: with the host's token, a
 * program could have the host write for it.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { Effect, type Scope } from "effect";

import { Failure, failure, messageOf } from "../base/errors.ts";
import { processRunning } from "./process.ts";
import { mac } from "./write-block-mac.ts";
import { windows } from "./write-block-windows.ts";

export const CANNOT_BLOCK =
  "m4code can only keep an agent's writes in its project on macOS and up-to-date Windows 11. Turn off “Only write in this project” to run it here.";

/** Every path that starts with `prefix`. A kind of its own, as any character may be in a folder's real name. */
export interface StartingWith {
  readonly prefix: string;
}

/** What one agent needs to write outside the project to work at all, and which of that it must leave alone. */
export interface AgentFiles {
  /** Its sessions, sign-in and caches. */
  readonly state: readonly (string | StartingWith)[];
  /** Settings, hooks and instructions inside `state`. Later sessions read them, and those may not be held to a project. */
  readonly settings: readonly string[];
}

export const NO_FILES: AgentFiles = { state: [], settings: [] };

export interface BlockRequest {
  /** The folder the session works in. */
  readonly project: string;
  /** The `.git` folder it commits to, which a worktree has outside itself. */
  readonly repository: string | null;
  /** The worktree's own gitdir (inside `repository/worktrees/<name>`), or `repository` for a main checkout. */
  readonly gitDir?: string | null;
  /** m4code's data folder. */
  readonly data: string;
  readonly files: AgentFiles;
}

/** A program to start. `env` is its whole environment. */
export interface Program {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

export interface WriteBlock {
  /** A folder of its own for temporary files, removed with the program. */
  readonly scratch: string;
  readonly env: Readonly<Record<string, string>>;
  /** How to start a program held to its folders. */
  readonly wrap: (program: Program) => Effect.Effect<Program, Failure>;
}

/** How one system does it. */
export interface Backend {
  /** The folder that scratch folders are made in. */
  readonly scratchRoot: string;
  /** Whether this computer has what it takes. */
  readonly available: () => boolean;
  /** It and `wrap` throw rather than give a block that doesn't hold. `close` runs once the program is gone. */
  readonly ready: (request: BlockRequest, scratch: string) => { readonly env: Readonly<Record<string, string>>; readonly wrap: (program: Program) => Program; readonly close: () => void };
}

const backend: Backend | null = process.platform === "darwin" ? mac : process.platform === "win32" ? windows : null;
let available: boolean | null = null;

/** Whether this computer can hold an agent to its project. */
export const canBlockWrites = (): boolean => (available ??= backend?.available() ?? false);

/** The scratch folders in use, by name. */
const inUse = new Set<string>();

function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Something still holds a file there; a later sweep or macOS gets it.
  }
}

/** Removes what earlier programs left: one that writes as it ends makes its folder anew, and a host that crashed removes
 * none. The name says whose it is, so another running host's stay. */
function sweep(root: string): void {
  for (const name of readdirSync(root)) {
    const owner = /^m4code-(\d+)-[0-9a-f]{8}$/.exec(name)?.[1];
    if (owner === undefined || inUse.has(name) || (Number(owner) !== process.pid && processRunning(Number(owner)))) continue;
    remove(join(root, name));
  }
}

const held = <A>(attempt: () => A): Effect.Effect<A, Failure> =>
  Effect.try({
    try: attempt,
    catch: (error) => (error instanceof Failure ? error : failure(`m4code couldn't keep this session's writes in its project: ${messageOf(error)}`, error)),
  });

/** Readies a block for one program. Its scratch folder goes when the scope closes. Fails rather than let it run open. */
export const blockWrites = (request: BlockRequest): Effect.Effect<WriteBlock, Failure, Scope.Scope> =>
  Effect.acquireRelease(
    held(() => {
      if (backend === null || !canBlockWrites()) throw failure(CANNOT_BLOCK);
      mkdirSync(backend.scratchRoot, { recursive: true });
      sweep(backend.scratchRoot);
      const name = `m4code-${process.pid}-${randomUUID().slice(0, 8)}`;
      const scratch = join(backend.scratchRoot, name);
      mkdirSync(scratch, { mode: 0o700 });
      inUse.add(name);
      try {
        const ready = backend.ready(request, scratch);
        return { close: ready.close, wrap: (program: Program) => held(() => ready.wrap(program)), scratch, env: { TMPDIR: scratch, TMP: scratch, TEMP: scratch, CLAUDE_CODE_TMPDIR: scratch, ...ready.env } };
      } catch (error) {
        inUse.delete(name);
        remove(scratch);
        throw error;
      }
    }),
    ({ scratch, close }) =>
      Effect.sync(() => {
        close();
        inUse.delete(basename(scratch));
        remove(scratch);
      }),
  );
