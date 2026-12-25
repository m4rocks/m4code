import { charCount, firstChars } from "../base/text.ts";

/** CSI and OSC sequences, including OSC links terminated by ESC backslash. */
export function stripAnsi(input: string): string {
  let out = "";
  for (let n = 0; n < input.length; n++) {
    const c = input[n]!;
    if (c === "\x1b") {
      if (input[n + 1] === "[") {
        n += 2;
        while (n < input.length && !(input[n]! >= "@" && input[n]! <= "~")) n++;
      } else if (input[n + 1] === "]") {
        n += 2;
        while (n < input.length) {
          if (input[n] === "\x07") break;
          if (input[n] === "\x1b" && input[n + 1] === "\\") {
            n++;
            break;
          }
          n++;
        }
      }
    } else if (c !== "\r") out += c;
  }
  return out;
}
const RUNNERS: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ["cargo", ["cargo", "rust"], ["cargo "]],
  ["vitest", ["vitest", "vp"], ["vitest", "vp test", "vp run test"]],
  ["tsc", ["tsc", "typescript"], ["tsc", "typecheck"]],
  ["pytest", ["pytest"], ["pytest"]],
  ["go", ["go"], ["go test"]],
  ["jest", ["jest"], ["jest"]],
  ["lint", ["lint", "oxlint", "eslint"], ["oxlint", "eslint"]],
];
const linesOf = (raw: string) => raw.replace(/\n$/, "").split("\n");
function generic(text: string, passed: boolean): string {
  const lines = linesOf(text).filter((l) => l.trim() !== "");
  if (passed) return lines.slice(-6).join("\n");
  const matched = lines.filter((l) => /error|fail|panic|exception/i.test(l)).slice(0, 35);
  return (matched.length > 0 ? matched : lines.slice(-25)).join("\n");
}
const fallback = (found: readonly string[], text: string) => (found.length === 0 ? generic(text, false) : found.join("\n"));
function block(
  lines: readonly string[],
  start: number,
  head: string,
  most: number,
  ends: (line: string) => boolean,
): readonly [string, number] {
  let end = start + 1;
  while (end < Math.min(lines.length, start + most) && !ends(lines[end]!)) end++;
  return [[head, ...lines.slice(start + 1, end).filter((l) => l.trim() !== "")].join("\n"), end];
}
function cargo(text: string, passed: boolean): string {
  const lines = linesOf(text);
  const summary = lines.filter((l) => l.startsWith("test result:") || l.trimStart().startsWith("Finished ")).map((l) => l.trim());
  if (passed) {
    const warnings = lines.filter((l) => /^warning[:[]/.test(l)).length;
    if (warnings > 0) summary.push(`${warnings} compiler warnings`);
    return summary.join("\n");
  }
  const found: string[] = [];
  const seen = new Set<string>();
  const isError = (l: string) => l.startsWith("error[") || l.startsWith("error:");
  for (let n = 0; n < lines.length;) {
    const line = lines[n]!;
    if (isError(line)) {
      const [value, end] = block(lines, n, line, 7, (next) => isError(next) || next.startsWith("warning"));
      if (!seen.has(value)) {
        found.push(value);
        seen.add(value);
      }
      n = end;
    } else if (line.trimStart().startsWith("---- ") && line.trimEnd().endsWith(" stdout ----")) {
      const [value, end] = block(
        lines,
        n,
        line.trim(),
        12,
        (next) => next.trimStart().startsWith("---- ") || next.trim() === "failures:" || next.startsWith("test result:"),
      );
      found.push(value);
      n = end;
    } else n++;
  }
  return found.length === 0 ? generic(text, false) : [...found, ...summary].join("\n");
}
function jsTests(text: string, passed: boolean): string {
  const lines = linesOf(text);
  const counts = lines.map((l) => l.trim()).filter((l) => /^(Test Files|Tests |Tests:|Test Suites:)/.test(l));
  if (passed) return counts.join("\n");
  const found: string[] = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.trim();
    if (!/^(FAIL |× |✕ |● )/.test(line)) continue;
    const value = [line];
    for (const next of lines.slice(n + 1, n + 7)) {
      const t = next.trim();
      if (t === "" || /^(FAIL |✓ |Test Files)/.test(t)) break;
      value.push(`  ${t}`);
    }
    found.push(value.join("\n"));
  }
  return found.length === 0 ? generic(text, false) : [...found, ...counts].join("\n");
}
function tsc(text: string, passed: boolean): string {
  if (passed) return "0 TypeScript errors.";
  const lines = linesOf(text);
  const found = new Set<string>();
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (!line.includes("error TS")) continue;
    const why: string[] = [];
    while (
      n + 1 < lines.length &&
      lines[n + 1]!.startsWith("  ") &&
      lines[n + 1]!.trim() !== "" &&
      !lines[n + 1]!.includes("error TS")
    )
      why.push(lines[++n]!.trimEnd());
    found.add([line.trim(), ...why.slice(-4)].join("\n"));
  }
  return found.size === 0
    ? generic(text, false)
    : `${found.size} unique TypeScript errors:\n${[...found].slice(0, 40).join("\n")}`;
}
function pytest(text: string, passed: boolean): string {
  const lines = linesOf(text);
  const summary = lines
    .filter((l) => l.includes(" passed") || l.includes(" failed") || l.startsWith("FAILED "))
    .map((l) => l.trim());
  if (passed) return summary.at(-1) ?? "";
  const found = lines
    .filter((l) => /^(FAILED |E   |ERROR )/.test(l.trim()))
    .slice(0, 50)
    .map((l) => l.trimEnd());
  if (found.length === 0) return generic(text, false);
  if (summary.length > 0) found.push(summary.at(-1)!);
  return found.join("\n");
}
function go(text: string, passed: boolean): string {
  const lines = linesOf(text);
  if (passed) return `${lines.filter((l) => l.startsWith("ok  ")).length} Go test packages passed.`;
  return fallback(
    lines
      .filter((l) => /^(--- FAIL:|FAIL)/.test(l.trim()) || l.trim().includes("_test.go:"))
      .slice(0, 50)
      .map((l) => l.trimEnd()),
    text,
  );
}
function lint(text: string, passed: boolean): string {
  const lines = linesOf(text);
  if (passed)
    return (
      lines
        .filter((l) => l.trim() !== "")
        .at(-1)
        ?.trim() ?? "0 lint issues."
    );
  return fallback(
    [...new Set(lines.filter((l) => /error|warning|× |╭─\[/i.test(l.trim())).map((l) => l.trimEnd()))].slice(0, 50),
    text,
  );
}

export function distill(
  command: string,
  runner: string | null,
  raw: string,
  exitCode: number,
  elapsedMs: number,
  logPath: string | null,
  timedOut: boolean,
): string {
  const clean = stripAnsi(raw);
  const lower = command.toLowerCase();
  const kind =
    RUNNERS.find(([, names, words]) =>
      runner === null ? words.some((word) => lower.includes(word)) : names.includes(runner.toLowerCase()),
    )?.[0] ?? "generic";
  const passed = exitCode === 0;
  const status = timedOut ? "TIMED OUT" : passed ? "PASSED" : "FAILED";
  const parser =
    kind === "cargo"
      ? cargo
      : kind === "vitest" || kind === "jest"
        ? jsTests
        : kind === "tsc"
          ? tsc
          : kind === "pytest"
            ? pytest
            : kind === "go"
              ? go
              : kind === "lint"
                ? lint
                : generic;
  const body = parser(clean, passed);
  let out = `${status} (exit ${exitCode}, ${elapsedMs}ms, parser=${kind}): \`${command}\`${body === "" ? "" : `\n${body}`}`;
  if (charCount(out) > 6000) out = `${firstChars(out, 6000)}\n… [distilled output capped at 6000 chars]`;
  if (logPath !== null) out += `\nFull log: ${logPath.replaceAll("\\", "/")}`;
  return out;
}
