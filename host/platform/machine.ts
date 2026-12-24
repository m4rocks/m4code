/** What this computer is called and what sort it is. */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

import { Effect } from "effect";

import type { MachineKind } from "@/protocol/MachineKind";

import { run } from "./command.ts";
import { powershell, powershellArgs } from "./powershell.ts";

/** What a program printed, when it succeeded. */
const output = (program: string, args: readonly string[]): Effect.Effect<string | null> =>
  run(program, args).pipe(
    Effect.map((done) => (done.code === 0 ? done.stdout.toString("utf8").trim() : null)),
    Effect.orElseSucceed(() => null),
  );

function etcHostname(): string | null {
  try {
    return readFileSync("/etc/hostname", "utf8").trim();
  } catch {
    return null;
  }
}

/** This machine's name, for the host descriptor and device lists. */
export const hostName: Effect.Effect<string> = Effect.gen(function* () {
  const env = process.env["HOSTNAME"] || process.env["COMPUTERNAME"];
  // A Mac has no `/etc/hostname`, and an app started from Finder has no `$HOSTNAME`: the name set in System Settings
  // is what its owner knows it by.
  const mac =
    env === undefined && process.platform === "darwin" ? (yield* output("/usr/sbin/scutil", ["--get", "ComputerName"])) || null : null;
  const system = process.platform === "win32" ? null : hostname().replace(/(\.local)+$/, "");
  return (env ?? mac ?? etcHostname() ?? system) || "this computer";
});

/** SMBIOS: portable, laptop, notebook, sub notebook, tablet, convertible, detachable. */
export const chassisKind = (chassis: string): MachineKind =>
  ["8", "9", "10", "14", "30", "31", "32"].includes(chassis.trim()) ? "laptop" : "desktop";

const detect: Effect.Effect<MachineKind> = Effect.gen(function* () {
  if (process.platform === "win32") {
    // The role the firmware declares: 2 is mobile and 8 is slate. A battery alone is not enough, since a desktop's UPS
    // reports one.
    const role = yield* output(powershell, powershellArgs("(Get-CimInstance -ClassName Win32_ComputerSystem).PCSystemTypeEx"));
    return role === "2" || role === "8" ? "laptop" : "desktop";
  }
  if (process.platform === "darwin") {
    // Newer model names ("Mac15,3") say nothing; only a MacBook has an internal battery.
    const battery = yield* output("/usr/bin/pmset", ["-g", "batt"]);
    return battery?.includes("InternalBattery") === true ? "laptop" : "desktop";
  }
  try {
    return chassisKind(readFileSync("/sys/class/dmi/id/chassis_type", "utf8"));
  } catch {
    return "desktop";
  }
});

let detected: Promise<MachineKind> | null = null;

/** Whether this computer is a laptop or a desktop. Asked once; it takes a while on Windows, so callers should use a
 * stored kind when there is one and keep any first-start wait short. */
export const machineKind: Effect.Effect<MachineKind> = Effect.suspend(() => {
  detected ??= Effect.runPromise(detect);
  const asking = detected;
  return Effect.promise(() => asking);
});
