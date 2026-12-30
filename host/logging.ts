/** Logs stay local: NDJSON under `<data>/logs/`, one file per process kind, the previous run kept as `.1`. */
import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";

import { Cause, Logger, References } from "effect";

type Level = "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR";

const LEVELS: readonly Level[] = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR"];
const ROTATE_AT = 5 * 1024 * 1024;

let file: number | null = null;
let lowest = LEVELS.indexOf("INFO");

/** The level `M4CODE_LOG` asks for: a bare level, or the one given for m4code in a list of `target=level`. */
function levelFrom(filter: string | undefined): number {
  for (const part of (filter ?? "").split(",")) {
    const [target, level] = part.includes("=") ? part.split("=", 2) : ["", part];
    if (target !== "" && !target!.startsWith("m4code")) continue;
    const at = LEVELS.indexOf(level!.trim().toUpperCase() as Level);
    if (at >= 0) return at;
  }
  return LEVELS.indexOf("INFO");
}

/** Opens `<data>/logs/<kind>.ndjson`. A log that cannot be opened is no reason not to run. */
export function init(data: string, kind: string): void {
  close();
  lowest = levelFrom(process.env["M4CODE_LOG"]);
  const dir = join(data, "logs");
  const path = join(dir, `${kind}.ndjson`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return;
  }
  try {
    if (statSync(path).size > ROTATE_AT) renameSync(path, join(dir, `${kind}.1.ndjson`));
  } catch {
    // No log yet, or one that stays where it is.
  }
  try {
    file = openSync(path, "a");
  } catch {
    file = null;
  }
}

export function close(): void {
  if (file !== null) closeSync(file);
  file = null;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /([?&](?:token|access_token|secret|key)=)[^&\s"']+/gi,
  /(["']?(?:token|secret|password|authorization|api[_-]?key|vapidPrivate)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
];

function redactText(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "$1[REDACTED]");
  return out;
}

function redactField(value: unknown, depth = 0): unknown {
  if (depth > 4) return value;
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactField(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(token|secret|password|authorization|vapidPrivate|tokenHash)$/i.test(k)) out[k] = "[REDACTED]";
      else out[k] = redactField(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Writes one line, from code that is not an Effect. */
export function log(level: Level, message: string, fields: Readonly<Record<string, unknown>> = {}, at = new Date()): void {
  if (file === null || LEVELS.indexOf(level) < lowest) return;
  const safeFields = redactField(fields) as Record<string, unknown>;
  const line = { timestamp: at.toISOString(), level, fields: { message: redactText(message), ...safeFields }, target: "m4code" };
  try {
    writeSync(file, `${JSON.stringify(line)}\n`);
  } catch {
    // A full disk must not stop the host.
  }
}

const words = (value: unknown): string => (typeof value === "string" ? value : inspect(value, { breakLength: Infinity }));

const EFFECT_LEVELS: Readonly<Record<string, Level>> = { Trace: "TRACE", Debug: "DEBUG", Info: "INFO", Warn: "WARN", Error: "ERROR", Fatal: "ERROR" };

const logger = /*#__PURE__*/ Logger.make<unknown, void>(({ message, logLevel, cause, fiber, date }) => {
  const parts = Array.isArray(message) ? message : [message];
  const fields: Record<string, unknown> = { ...fiber.getRef(References.CurrentLogAnnotations) };
  if (cause.reasons.length > 0) fields["cause"] = Cause.pretty(cause);
  log(EFFECT_LEVELS[logLevel] ?? "INFO", parts.map(words).join(" "), fields, date);
});

/** Sends `Effect.log*` to the file. Levels below `M4CODE_LOG` are dropped by `log`. */
export const layer = /*#__PURE__*/ Logger.layer([logger]);
