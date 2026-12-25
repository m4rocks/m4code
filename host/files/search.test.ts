import { describe, expect, it } from "vite-plus/test";

import { tempDir, write } from "../git/test-repo.ts";
import { definition } from "./definition.ts";
import { findSymbols, rankProject } from "./search.ts";

describe("search", () => {
  it("reads the keyword and name a line defines", () => {
    expect(definition("pub async fn run(")).toEqual({ kind: "fn", name: "run" });
    expect(definition("  export default class Éa$_1<T> {")).toEqual({ kind: "class", name: "Éa$_1" });
    for (const line of ["\ufefffn x", "fn 1x", "fn (", "let x", "pub fn", ""]) expect(definition(line), line).toBeNull();
  });

  it("puts a shorter name before an earlier file", async () => {
    const root = tempDir();
    write(root, { "a.rs": "fn runners() {}", "b.rs": "fn runs() {}" });
    expect((await findSymbols({ root, query: "run" })).map((s) => s.name)).toEqual(["runs", "runners"]);
  });

  it("orders exact names, then prefixes, then the rest, shorter first", async () => {
    const root = tempDir();
    write(root, {
      "b.ts": "function reRun() {}\r\nfunction runner() {}\r\nfunction Run() {}",
      "a.rs": "fn run() {}\nfn runs() {}",
      "bin": new Uint8Array([102, 110, 32, 114, 117, 110, 233]),
      "big.rs": `fn run_big() {}\n${"x".repeat(513 * 1024)}`,
    });
    const found = await findSymbols({ root, query: " RUN " });
    expect(found.map((s) => [s.name, s.path, s.line])).toEqual([
      ["run", "a.rs", 1], ["Run", "b.ts", 3], ["runs", "a.rs", 2], ["runner", "b.ts", 2], ["reRun", "b.ts", 1],
    ]);
    expect(await findSymbols({ root, query: "run", limit: 1 })).toHaveLength(1);
    expect(await findSymbols({ root, query: "  " })).toEqual([]);
    expect(await rankProject({ root, query: "ars" })).toEqual(["a.rs"]);
  });
});
