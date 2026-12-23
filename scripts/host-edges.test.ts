import { expect, test } from "vite-plus/test";
import { scanImports, violations } from "./host-edges.ts";

test("scans multiline imports, re-exports and dynamic imports with lines", () => {
  expect(scanImports(`// import "ignored"\nimport type {\n  X\n} from "@/protocol/X";\nexport { x } from "../rpc/x.ts";\nimport("electron");`)).toEqual([
    { specifier: "@/protocol/X", line: 2, typeOnly: true },
    { specifier: "../rpc/x.ts", line: 5, typeOnly: false },
    { specifier: "electron", line: 6, typeOnly: false },
  ]);
});

test("reports the file, line and rule for forbidden edges", () => {
  const errors = violations("host/harness/example.ts", `import type { X } from "@/protocol/X";\nimport { x } from "../rpc/x.ts";`, process.cwd());
  expect(errors).toEqual(["host/harness/example.ts:2: adapters are driven by a session and never reach back (../rpc/x.ts)"]);
});
