/**
 * A Windows Job Object for one started program and everything it starts. Node's `node:ffi` (Node 26) reaches
 * kernel32 directly; a runtime without it (Electron's Node 24) gets null and `killTree` falls back to `taskkill`.
 * A job handle names the process tree, never a PID that may have been reused after the first process exited.
 */
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

type FfiFunction = (...args: unknown[]) => unknown;

interface Ffi {
  dlopen(path: string, definitions: Record<string, { arguments: string[]; return: string }>): { functions: Record<string, FfiFunction> };
  getRawPointer(view: ArrayBufferView): bigint;
  getUint32(pointer: bigint, offset?: number): number;
  getUint64(pointer: bigint, offset?: number): bigint;
}

interface Kernel {
  CreateJobObjectW: FfiFunction;
  SetInformationJobObject: FfiFunction;
  AssignProcessToJobObject: FfiFunction;
  OpenProcess: FfiFunction;
  TerminateJobObject: FfiFunction;
  QueryInformationJobObject: FfiFunction;
  GetProcessTimes: FfiFunction;
  GetSystemTimePreciseAsFileTime: FfiFunction;
  CloseHandle: FfiFunction;
}

const require = createRequire(import.meta.url);

let ffi: Ffi | null = null;
if (process.platform === "win32") {
  const original = process.emitWarning.bind(process);
  // Loading node:ffi prints an ExperimentalWarning; importing it here is an implementation detail of process cleanup.
  process.emitWarning = ((...args: unknown[]) => {
    if (String(args[0]).includes("FFI is an experimental feature")) return;
    return (original as (...rest: unknown[]) => void)(...args);
  }) as typeof process.emitWarning;
  try {
    ffi = require("node:ffi") as Ffi;
  } catch {
    ffi = null;
  } finally {
    process.emitWarning = original as typeof process.emitWarning;
  }
}

let kernel: Kernel | null = null;
if (ffi !== null) {
  try {
    const { functions } = ffi.dlopen("kernel32.dll", {
      CreateJobObjectW: { arguments: ["pointer", "pointer"], return: "pointer" },
      SetInformationJobObject: { arguments: ["pointer", "u32", "pointer", "u32"], return: "i32" },
      AssignProcessToJobObject: { arguments: ["pointer", "pointer"], return: "i32" },
      OpenProcess: { arguments: ["u32", "i32", "u32"], return: "pointer" },
      TerminateJobObject: { arguments: ["pointer", "u32"], return: "i32" },
      QueryInformationJobObject: { arguments: ["pointer", "u32", "pointer", "u32", "pointer"], return: "i32" },
      GetProcessTimes: { arguments: ["pointer", "pointer", "pointer", "pointer", "pointer"], return: "i32" },
      GetSystemTimePreciseAsFileTime: { arguments: ["pointer"], return: "void" },
      CloseHandle: { arguments: ["pointer"], return: "i32" },
    });
    kernel = functions as unknown as Kernel;
  } catch {
    kernel = null;
  }
}

export const hasWindowsJobs = (): boolean => process.platform === "win32" && ffi !== null && kernel !== null;

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
/** JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: descendants die with the job handle too. */
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

/** The system clock as FILETIME (100 ns ticks since 1601), for checking a PID still names the process just spawned. */
export function preciseTime(): bigint {
  if (ffi === null || kernel === null) return 0n;
  const bytes = Buffer.alloc(8);
  kernel.GetSystemTimePreciseAsFileTime(bytes);
  return ffi.getUint64(ffi.getRawPointer(bytes), 0);
}

function creationTime(process: bigint): bigint | null {
  if (ffi === null || kernel === null) return null;
  const [created, exited, kernelTime, userTime] = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)];
  if (!kernel.GetProcessTimes(process, created, exited, kernelTime, userTime)) return null;
  return ffi.getUint64(ffi.getRawPointer(created), 0);
}

export interface WindowsJob {
  /** Ends every process in the job and waits for them to go, then closes the handle. */
  readonly terminate: () => Promise<void>;
}

export function startWindowsJob(pid: number, before: bigint, after: bigint): WindowsJob | null {
  if (ffi === null || kernel === null) return null;
  const api = kernel;
  const lib = ffi;
  const job = api.CreateJobObjectW(null, null) as bigint;
  if (job === 0n) return null;
  const limits = Buffer.alloc(144);
  limits.writeUInt32LE(LIMIT_KILL_ON_JOB_CLOSE, 16);
  if (!api.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.length)) {
    api.CloseHandle(job);
    return null;
  }
  const process = api.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) as bigint;
  if (process === 0n) {
    api.CloseHandle(job);
    return null;
  }
  try {
    const made = creationTime(process);
    // A PID reused after the child exited names a process created after the spawn returned; never adopt it.
    if (made === null || made < before - 10_000n || made > after + 10_000n) {
      api.CloseHandle(job);
      return null;
    }
    if (!api.AssignProcessToJobObject(job, process)) {
      api.CloseHandle(job);
      return null;
    }
  } finally {
    api.CloseHandle(process);
  }
  let closing: Promise<void> | null = null;
  return {
    terminate: () => {
      if (closing !== null) return closing;
      closing = (async () => {
        api.TerminateJobObject(job, 1);
        const info = Buffer.alloc(48);
        for (let tries = 0; tries < 400; tries++) {
          const asked = api.QueryInformationJobObject(job, 1, info, info.length, null);
          const active = asked ? lib.getUint32(lib.getRawPointer(info), 44) : 0;
          if (!asked || active === 0) break;
          await delay(5);
        }
        api.CloseHandle(job);
      })();
      return closing;
    },
  };
}
