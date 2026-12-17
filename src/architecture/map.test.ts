import { expect, it } from "vite-plus/test";

import { connections, contents, search, startingScope, trace } from "./map";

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
