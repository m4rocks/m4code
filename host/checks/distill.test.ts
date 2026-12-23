import { expect, test } from "vite-plus/test";

import { distill, stripAnsi } from "./distill.ts";

test("a link ended by an escape does not swallow the rest; colors and CR are removed", () => {
  expect(stripAnsi("a\n\x1b]8;;file:///x\x1b\\FAIL\x1b]8;;\x1b\\\nb\x1b]0;t\x07c")).toBe("a\nFAIL\nbc");
  expect(stripAnsi("\x1b[31merror\x1b[0m: bad\r\n")).toBe("error: bad\n");
});

test("cargo parser keeps only failures and deduplicates errors", () => {
  const raw =
    "running 120 tests\ntest a ... ok\ntest b ... ok\ntest broken ... FAILED\n\nfailures:\n\n---- broken stdout ----\nthread 'broken' panicked at src/lib.rs:10:5:\nassertion `left == right` failed\n  left: 1\n right: 2\n\ntest result: FAILED. 119 passed; 1 failed; 0 ignored\n";
  const out = distill("cargo test", null, raw, 101, 420, "/tmp/a.log", false);
  for (const text of ["FAILED (exit 101", "---- broken stdout ----", "119 passed; 1 failed", "Full log: /tmp/a.log"])
    expect(out).toContain(text);
  expect(out).not.toContain("test a ... ok");
  const duplicate = "error[E0308]: mismatched types\n --> src/a.rs:1:1\nerror[E0308]: mismatched types\n --> src/a.rs:1:1\n";
  expect(distill("cargo check", null, duplicate, 101, 50, null, false).match(/error\[E0308\]/g)).toHaveLength(1);
});

test("tsc vitest pytest and go parsers distill cleanly", () => {
  const tsc = "src/a.ts(1,2): error TS2322: Type 'number' is not assignable to type 'string'.\n";
  expect(distill("tsc --noEmit", null, tsc + tsc, 2, 100, null, false)).toContain("1 unique TypeScript errors");
  const nested =
    "a.ts(1,2): error TS2322: Type 'A' is not assignable to type 'B'.\n  Types of property 'port' are incompatible.\n    Type 'string' is not assignable to type 'number'.\na.ts(9,1): error TS1005: ';' expected.\n";
  const nout = distill("tsc --noEmit", null, nested, 2, 100, null, false);
  expect(nout).toContain("2 unique");
  expect(nout).toContain("Type 'string' is not assignable to type 'number'.");
  const vitest =
    " ✓ src/ok.test.ts (20 tests)\n FAIL src/bad.test.ts > fails\n   AssertionError: expected 1 to be 2\n Test Files  1 failed | 1 passed (2)\n Tests  1 failed | 20 passed (21)\n";
  const vout = distill("vp test", null, vitest, 1, 200, null, false);
  expect(vout).toContain("FAIL src/bad.test.ts");
  expect(vout).not.toContain("src/ok.test.ts");
  const pytest = "test_ok.py ....\nFAILED test_bad.py::test_x - AssertionError\nE   assert 1 == 2\n1 failed, 4 passed in 0.2s\n";
  const pout = distill("pytest", null, pytest, 1, 80, null, false);
  expect(pout).toContain("FAILED test_bad.py::test_x");
  expect(pout).not.toContain("test_ok.py");
  const go = "ok  \tpkg/a\t0.1s\n--- FAIL: TestX (0.00s)\n    x_test.go:12: want 1\nFAIL\tpkg/b\t0.1s\n";
  const gout = distill("go test ./...", null, go, 1, 90, null, false);
  expect(gout).toContain("--- FAIL: TestX");
  expect(gout).not.toContain("pkg/a");
});

test("the 6000-character cap counts code points, preserves the log and explicit parser selection", () => {
  expect(distill("sleep", null, "Command timed out after 5s.", -1, 5000, null, true)).toBe(
    "TIMED OUT (exit -1, 5000ms, parser=generic): `sleep`\nCommand timed out after 5s.",
  );
  const result = distill("cargo test", "generic", "😀".repeat(7000), 0, 1, "C:\\tmp\\log", false);
  expect(result).toContain("parser=generic");
  expect(result).toContain("… [distilled output capped at 6000 chars]");
  expect(result).toContain("Full log: C:/tmp/log");
  expect(result).not.toContain("\ufffd");
});
