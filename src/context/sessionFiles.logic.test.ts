import { expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { editedPaths, splitChanges } from "./sessionFiles.logic";

const tool = (kind: string, over: object): Entry =>
  ({ Tool: { id: "1", title: "", kind, status: "Done", content: [], locations: [], subagent: null, ...over } }) as Entry;

it("splits a shared folder's changes by the edits this session made", () => {
  const edited = editedPaths([
    { User: "go" },
    tool("edit", { locations: [["/work/app/src/a.ts", 3]] }),
    tool("edit", { content: [{ Diff: { path: "/work/app/web/b.ts", old: null, new: "" } }] }),
    tool("edit", { locations: [["docs/c.md", null]] }),
    tool("read", { locations: [["/work/app/src/read.ts", 1]] }),
  ], "/work/app/web");
  const files = ["src/a.ts", "web/b.ts", "web/docs/c.md", "src/read.ts", "a.ts", "rc/a.ts"].map((path) => ({ path }));
  const { own, others } = splitChanges(files, edited, "/work/app/web");
  expect(own.map((file) => file.path)).toEqual(["src/a.ts", "web/b.ts", "web/docs/c.md"]);
  expect(others.map((file) => file.path)).toEqual(["src/read.ts", "a.ts", "rc/a.ts"]);

  const windows = editedPaths([tool("edit", { locations: [["C:\\work\\app\\a.ts", null]] })], "C:\\work\\app");
  expect(splitChanges([{ path: "a.ts" }], windows, "C:\\work\\app").own).toHaveLength(1);
});
