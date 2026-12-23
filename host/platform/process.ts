/** This program, and programs that outlive it. */
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { start } from "./command.ts";

/**
 * A running program that is replaced on disk, by a rebuild or an update, is reported by Linux with " (deleted)" on the
 * end, which nothing can start. The file now at the original path is the replacement, and it is the one to start.
 */
export function withoutDeletedMark(path: string): string {
  const mark = " (deleted)";
  return path.endsWith(mark) && !existsSync(path) ? path.slice(0, -mark.length) : path;
}

/** How to start this same host again, for the helpers m4code runs as itself. */
export function ownCommand(): { program: string; args: string[]; env: Record<string, string> } {
  const script = process.argv[1];
  return {
    program: withoutDeletedMark(process.execPath),
    args: script === undefined ? [] : [resolve(script)],
    env: process.versions["electron"] === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" },
  };
}

/**
 * The desktop program, which autostart registers. On Linux that is the AppImage itself rather than the copy it mounted,
 * which is gone after the next boot.
 */
export function appProgram(): string {
  const image = process.platform === "linux" ? process.env["APPIMAGE"] : undefined;
  return image || withoutDeletedMark(process.execPath);
}

/** Starts a program fully detached, without flashing a console window. */
export const spawnDetached = (program: string, args: readonly string[]): Effect.Effect<void, Failure> =>
  Effect.callback<void, Failure>((resume) => {
    let child: ChildProcess;
    try {
      child = start(program, args, { detached: true, stdio: "ignore" });
    } catch (error) {
      resume(Effect.fail(failure(messageOf(error), error)));
      return;
    }
    child.unref();
    child.once("spawn", () => resume(Effect.void));
    child.once("error", (error) => resume(Effect.fail(failure(error.message, error))));
  });

/** Whether a process with this id is running right now. */
export function processRunning(pid: number): boolean {
  // Signal 0 only checks. Ids of 0 and below name groups of processes, not one.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
