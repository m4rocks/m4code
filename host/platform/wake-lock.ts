/**
 * Keeps the computer from sleeping on its own while the scope is open, so a running host and its sessions are not
 * suspended when the user walks away or connects from another device. The display may still turn off.
 */
import { Effect, type Scope } from "effect";

import { log } from "../logging.ts";
import { startScoped } from "./command.ts";
import { powershell, powershellArgs } from "./powershell.ts";

/**
 * `SetThreadExecutionState` holds for the thread that called it, so one PowerShell sets it and then waits for its input
 * to close, which also happens when the host is killed. 0x80000001 is ES_CONTINUOUS with ES_SYSTEM_REQUIRED.
 */
const WINDOWS_SCRIPT =
  "$power = Add-Type -PassThru -Name Power -Namespace M4code -MemberDefinition " +
  "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'; " +
  "if ($power::SetThreadExecutionState([uint32]'0x80000001') -eq 0) { exit 1 }; " +
  "[Console]::Out.WriteLine('held'); $null = [Console]::In.ReadToEnd()";

/** The program that holds the lock. Each ends by itself when the host does. */
export function wakeCommand(platform: NodeJS.Platform, pid: number): { program: string; args: string[] } {
  if (platform === "win32") return { program: powershell, args: powershellArgs(WINDOWS_SCRIPT) };
  if (platform === "darwin") return { program: "caffeinate", args: ["-i", "-w", String(pid)] };
  // `cat` ends when its input, a pipe from the host, closes.
  return { program: "systemd-inhibit", args: ["--what=idle", "--who=m4code", "--why=m4code host is running", "--mode=block", "cat"] };
}

/** Never fails: a machine that cannot hold a wake lock is logged and runs without one. */
export const wakeLock: Effect.Effect<void, never, Scope.Scope> = Effect.suspend(() => {
  const { program, args } = wakeCommand(process.platform, process.pid);
  return startScoped(program, args, { stdio: ["pipe", "pipe", "ignore"] });
}).pipe(
  Effect.map((child) => {
    child.stdin?.on("error", () => undefined);
    child.stdout?.resume();
    // Ended by the scope it has no exit code; one means it gave up by itself.
    child.once("exit", (code) => {
      if (code !== null && code !== 0) log("WARN", "could not hold the wake lock", { code });
    });
  }),
  Effect.catch((error) => Effect.sync(() => log("WARN", "could not acquire a wake lock", { why: error.message }))),
);
