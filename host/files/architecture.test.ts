import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { run, tempDir, write } from "../git/test-repo.ts";
import { FILE_LIMIT, IMPORT_LIMIT, indexed, scan, type Scan, snapshot } from "./architecture.ts";
import { SYMBOL_FILE_LIMIT } from "./definition.ts";

const project = (files: Record<string, string | Uint8Array>) => {
  const root = tempDir();
  write(root, files);
  return root;
};
const edges = (map: Scan) => map.imports.map((e) => [e.from, e.to]).sort((a, b) => String(a).localeCompare(String(b)));
const has = (map: Scan, to: string, line: number) => map.imports.some((e) => e.to === to && e.line === line);

describe("architecture scan", () => {
  it("resolves module declarations and multiline imports without crossing packages", async () => {
    const root = project({
      "pkg/Cargo.toml": "",
      "pkg/src/lib.rs": "pub(crate) mod auth;",
      "pkg/src/auth.rs": "pub fn login() {}",
      "pkg/src/main.ts": "import {\n  login\n} from '@/auth.js';\nimport '../missing';",
      "pkg/src/auth.ts": "export function login() {}",
      "binary.ts": "bad\0text",
      "large.rs": "x".repeat(SYMBOL_FILE_LIMIT + 1),
      "latin.ts": new Uint8Array([233]),
    });
    const map = await snapshot(root);
    expect(map.skipped).toBe(3);
    expect(map.imports).toHaveLength(2);
    expect(has(map, "pkg/src/auth.ts", 3)).toBe(true);
    expect(has(map, "pkg/src/auth.rs", 1)).toBe(true);
  });

  it("resolves only local targets and keeps source lines", async () => {
    const root = project({
      "src/ui/index.ts": "export function render() {}",
      "src/main.ts": "// import './ui';\nimport { render } from './ui';\nimport 'missing';",
      "Cargo.toml": "",
      "src/lib.rs": "use crate::store::Db;",
      "src/store.rs": "pub struct Db;",
    });
    let linked = 0;
    try {
      symlinkSync(join(root, "src/main.ts"), join(root, "link.ts"), "file");
      linked = 1;
    } catch {
      // Windows needs developer mode or elevation to create one.
    }
    const map = await snapshot(root);
    expect([map.files.length, map.skipped, map.truncated, map.imports.length]).toEqual([4, linked, false, 2]);
    expect(map.imports.some((e) => e.from === "src/main.ts" && e.to === "src/ui/index.ts" && e.line === 2)).toBe(true);
    expect(has(map, "src/store.rs", 1)).toBe(true);
    expect(map.symbols.some((s) => s.name === "render" && s.line === 1)).toBe(true);
  });

  it("resolves relative Rust paths, groups and binaries", async () => {
    const root = project({
      "Cargo.toml": "",
      "src/lib.rs": "pub mod host;\npub mod store;\nuse crate::{host::Host, store::{Db, Row}};",
      "src/host/mod.rs": "mod rpc;\nmod workers;",
      "src/host/rpc.rs": "use super::workers::files;\nuse self::inner::X;",
      "src/host/rpc/inner.rs": "pub struct X;",
      "src/host/workers/mod.rs": "pub mod files;",
      "src/host/workers/files.rs": "use super::super::rpc;\nuse super::super::super::super::escape;",
      "src/store.rs": "pub struct Db;",
      "src/bin/tool.rs": "mod helper;\nuse crate::helper::run;",
      "src/bin/helper.rs": "pub fn run() {}",
      // A module folder named src inside the crate must not become a crate root.
      "src/gen/src/mod.rs": "use crate::store::Db;",
      "src/gen/mod.rs": "mod src;",
    });
    expect(edges(await snapshot(root))).toEqual([
      ["src/bin/tool.rs", "src/bin/helper.rs"],
      ["src/bin/tool.rs", "src/bin/helper.rs"],
      ["src/gen/mod.rs", "src/gen/src/mod.rs"],
      ["src/gen/src/mod.rs", "src/store.rs"],
      ["src/host/mod.rs", "src/host/rpc.rs"],
      ["src/host/mod.rs", "src/host/workers/mod.rs"],
      ["src/host/rpc.rs", "src/host/rpc/inner.rs"],
      ["src/host/rpc.rs", "src/host/workers/files.rs"],
      ["src/host/workers/files.rs", "src/host/rpc.rs"],
      ["src/host/workers/mod.rs", "src/host/workers/files.rs"],
      ["src/lib.rs", "src/host/mod.rs"],
      ["src/lib.rs", "src/host/mod.rs"],
      ["src/lib.rs", "src/store.rs"],
      ["src/lib.rs", "src/store.rs"],
    ]);
  });

  it("resolves nothing for a path that climbs above its crate", async () => {
    const root = project({ "Cargo.toml": "", "src/store.rs": "", "src/host/x.rs": "use super::super::super::store;" });
    expect(edges(await snapshot(root))).toEqual([]);
  });

  it("uses the tsconfig alias and never climbs above the root", async () => {
    const root = project({
      "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./web/*"]}}}',
      "web/ui/button.tsx": "export function Button() {}",
      "web/app/page.tsx": "import { Button } from '@/ui/button';\nimport x from '../../../../outside';",
      "docs/example.ts": "import '../web/ui/button';",
      "web/vendor.min.js": "function minified(){}",
      "web/long.ts": `export const x = '${"y".repeat(3000)}';\nexport function kept() {}`,
    });
    const map = await snapshot(root);
    expect(edges(map)).toEqual([
      ["docs/example.ts", "web/ui/button.tsx"],
      ["web/app/page.tsx", "web/ui/button.tsx"],
    ]);
    expect(map.files).not.toContain("web/vendor.min.js");
    expect(map.symbols.some((s) => s.name === "kept")).toBe(true);
    expect(map.symbols.some((s) => s.name === "x")).toBe(false);
  });

  it("follows Python, Go, JVM and C imports", async () => {
    const root = project({
      "py/app/__init__.py": "",
      "py/app/models.py": "class User: pass",
      "py/app/views.py": "from .models import User\nfrom . import util\nimport app.models as m\nfrom os import path",
      "py/app/util.py": "",
      // Standard-library names never resolve to a project folder that shares a segment, nor across languages.
      "py/app/net.py": "from http.client import HTTPConnection\nimport logging.handlers\nimport com.shop.Thing",
      "py/app/http/__init__.py": "",
      "jvm/com/shop/Thing.java": "",
      "go/go.mod": "module example.com/shop\n\ngo 1.22",
      "go/main.go": 'package main\n\nimport (\n\t"fmt"\n\tcart "example.com/shop/cart"\n)',
      "go/cart/cart.go": "package cart",
      "go/cart/cart_test.go": "package cart",
      "jvm/com/shop/Order.java": "import com.shop.billing.Invoice;\nimport static com.shop.billing.Invoice.total;\nimport com.shop.*;\nimport java.util.List;",
      "jvm/com/shop/billing/Invoice.kt": "class Invoice",
      "c/src/main.c": '#include "util.h"\n#include <stdio.h>\n#include "net/socket.h"',
      "c/src/util.h": "",
      "c/include/net/socket.h": "",
    });
    expect(edges(await snapshot(root))).toEqual([
      ["c/src/main.c", "c/include/net/socket.h"],
      ["c/src/main.c", "c/src/util.h"],
      ["go/main.go", "go/cart/cart.go"],
      ["jvm/com/shop/Order.java", "jvm/com/shop/billing/Invoice.kt"],
      ["jvm/com/shop/Order.java", "jvm/com/shop/billing/Invoice.kt"],
      ["py/app/views.py", "py/app/models.py"],
      ["py/app/views.py", "py/app/models.py"],
      ["py/app/views.py", "py/app/util.py"],
    ]);
  });

  it("does not let unresolved candidates use up the import cap", async () => {
    const root = project({ "src/a.ts": `${"import './missing';\n".repeat(IMPORT_LIMIT + 10)}import './b';`, "src/b.ts": "" });
    const map = await snapshot(root);
    expect(edges(map)).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(map.truncated).toBe(false);
  });

  // Creating and scanning FILE_LIMIT real files can take far longer than the file's 60 s timeout on a loaded disk (an
  // antivirus opens each new file), so this one test gets three minutes.
  it("scans source folders first when capped", { timeout: 180_000 }, async () => {
    const files: Record<string, string> = { "src/main.ts": "" };
    for (let i = 0; i < FILE_LIMIT; i++) files[`aaa_docs/${i}.ts`] = "";
    const map = await snapshot(project(files));
    expect(map.truncated).toBe(true);
    expect(map.files).toContain("src/main.ts");
  });

  it("indexes paths once for the wire", async () => {
    const root = project({ "src/a.ts": "import './b';\nexport function a() {}", "src/b.ts": "export function b() {}" });
    const wire = indexed(await snapshot(root));
    expect(wire.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(wire.imports[0]).toMatchObject({ from: 0, to: 1, line: 1 });
    expect(wire.symbols.some((s) => s.file === 1 && s.name === "b")).toBe(true);
    expect(await run(scan(root))).toEqual(wire);
  });
});
