import { expect, it } from "vite-plus/test";

import { connections, contents, expand, search, startingScope, trace } from "./map";

const files = ["src/chat/view.ts", "src/chat/send.ts", "src/chatbot/bot.ts", "src/api/call.ts", "index.ts"];
const edge = (from: number, to: number) => ({ from: files[from]!, to: files[to]!, line: 3, specifier: "./example" });
const map = {
  files,
  symbols: [{ path: files[1]!, name: "sendPrompt", kind: "function", line: 42 }],
  imports: [edge(0, 1), edge(1, 0), edge(1, 3), edge(2, 0), edge(4, 2), edge(4, 0)],
  skipped: 0,
  truncated: false,
};

it("keeps direction, path boundaries and source evidence when collapsing folders", () => {
  const view = connections(map, "src/chat/");
  expect([...view.incoming]).toEqual([["src/chatbot/", [edge(2, 0)]], ["index.ts", [edge(4, 0)]]]);
  expect([...view.outgoing]).toEqual([["src/api/", [edge(1, 3)]]]);
  expect(contents(map, "src/chat/")).toEqual([["src/chat/send.ts", 1], ["src/chat/view.ts", 1]]);
  expect(startingScope(map)).toBe("src/chat/");
});

it("retains definition locations and does not invent a path from an isolated node", () => {
  expect(search(map, "PROMPT")).toEqual([{ name: "sendPrompt", path: "src/chat/send.ts", line: 42 }]);
  expect(trace(map, "src/api/call.ts", "index.ts")).toEqual([]);
  expect(startingScope({ ...map, imports: [] })).toBe("");
});

it("takes the shortest directed path through cycles", () => {
  expect(trace(map, "index.ts", "src/api/call.ts")).toEqual([edge(4, 0), edge(0, 1), edge(1, 3)]);
  expect(trace(map, "src/chat/view.ts", "index.ts")).toEqual([]);
});

it("expands indexed paths and drops rows that point past the file list", () => {
  const wire = {
    files: ["a.ts", "b.ts"],
    symbols: [{ file: 1, line: 2, name: "b", kind: "function" }, { file: 9, line: 1, name: "lost", kind: "const" }],
    imports: [{ from: 0, to: 1, line: 1, specifier: "./b" }, { from: 0, to: 5, line: 2, specifier: "./gone" }],
    truncated: true,
    skipped: 1,
  };
  expect(expand(wire)).toEqual({
    files: ["a.ts", "b.ts"],
    symbols: [{ path: "b.ts", name: "b", kind: "function", line: 2 }],
    imports: [{ from: "a.ts", to: "b.ts", line: 1, specifier: "./b" }],
    truncated: true,
    skipped: 1,
  });
});
