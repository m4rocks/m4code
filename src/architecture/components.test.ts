import { expect, it } from "vite-plus/test";

import { fileCounts, indexMap, level } from "./components";
import type { ComponentMap } from "./map";

const component = (id: string, parent: number | null) => ({ id, name: id.toUpperCase(), purpose: "", parent, explored: false, pinned: false });
const files = ["host/rpc.rs", "host/session.rs", "harness/runner.rs", "harness/claude.rs", "harness/mod.rs", "protocol.rs", "build.rs"];
const edge = (from: number, to: number) => ({ from: files[from]!, to: files[to]!, line: 1, specifier: "x" });
const map: ComponentMap = {
  files,
  symbols: [],
  imports: [edge(0, 2), edge(1, 2), edge(2, 5), edge(3, 2), edge(4, 2), edge(0, 5), edge(6, 0), edge(1, 0)],
  truncated: false,
  skipped: 0,
  // host, harness (with runner and claude), protocol; build.rs is unassigned and harness/mod.rs stays with harness.
  components: [component("host", null), component("harness", null), component("runner", 1), component("claude", 1), component("protocol", null)],
  owners: [0, 0, 2, 3, 1, 4, null],
  project: "p",
  job: null,
};

const summary = (scope: number | null) => {
  const { nodes, links } = level(map, scope, indexMap(map));
  return {
    nodes: nodes.map((n) => `${n.key}${n.ghost ? " (outside)" : ""}: ${n.files.length}`),
    links: links.map((l) => `${l.from} -> ${l.to}: ${l.imports.length}`),
  };
};

it("counts the imports between top-level components and keeps unassigned files visible", () => {
  expect(summary(null)).toEqual({
    nodes: ["host: 2", "harness: 3", "protocol: 1", ":unassigned: 1"],
    links: ["host -> harness: 2", "harness -> protocol: 1", "host -> protocol: 1", ":unassigned -> host: 1"],
  });
});

it("opens a component into its children, its own files and the neighbours outside it", () => {
  expect(summary(1)).toEqual({
    nodes: ["host (outside): 0", "runner: 1", "claude: 1", "own:harness: 1", "protocol (outside): 0"],
    links: ["host -> runner: 2", "runner -> protocol: 1", "claude -> runner: 1", "own:harness -> runner: 1"],
  });
  expect(indexMap(map).chains[3]).toEqual([1, 3]);
  expect(fileCounts(map, indexMap(map))).toEqual([2, 3, 1, 1, 1]);
});
