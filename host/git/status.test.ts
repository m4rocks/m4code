import { describe, expect, it } from "vite-plus/test";

import { numstat, parseStatus, status } from "./status.ts";
import { commitAll, repo, run, sh, write } from "./test-repo.ts";

const listed = (porcelain: string) => parseStatus(porcelain).files.map((f) => [f.path, f.status]);

describe("status", () => {
  it("turns porcelain entries into the files a client shows", () => {
    const porcelain = "## main...origin/main [ahead 2, behind 1]\0 M a.txt\0R  b.txt\0a.txt\0?? d/x.txt\0";
    expect(parseStatus(porcelain)).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 2, behind: 1 });
    expect(listed(porcelain)).toEqual([["a.txt", " M"], ["b.txt", "R "], ["d/x.txt", "??"]]);
  });

  it("counts a rename git only expects to add as one file", () => {
    expect(listed("## main\0 R moved.txt\0orig.txt\0 M z.txt\0")).toEqual([["moved.txt", " R"], ["z.txt", " M"]]);
  });

  it("reads the branch header in its other shapes", () => {
    const header = (line: string) => parseStatus(`## ${line}\0`);
    expect(header("No commits yet on main")).toMatchObject({ branch: "main", upstream: null });
    expect(header("HEAD (no branch)")).toMatchObject({ branch: null, upstream: null });
    expect(header("main...origin/main [gone]")).toMatchObject({ branch: "main", upstream: null, ahead: 0 });
    expect(header("main...origin/main [behind 3]")).toMatchObject({ ahead: 0, behind: 3 });
  });

  it("reads numstat renames and binary files", () => {
    expect([...numstat("1\t2\ta\0-\t-\tbin\x003\t4\t\0old\0new\0")]).toEqual([["a", [1, 2]], ["bin", [0, 0]], ["new", [3, 4]]]);
  });

  it("counts lines, also of files git has never seen", async () => {
    const root = await repo();
    write(root, { "a.txt": "one\ntwo\n" });
    expect((await run(status(root))).files).toEqual([{ path: "a.txt", status: "??", added: 2, removed: 0 }]);
    await commitAll(root, "one");
    write(root, { "a.txt": "one\n2\n3\n", "new/no-newline": "x\ny", "bin": new Uint8Array([0, 10]), "staged": "s\n" });
    await sh(root, "add", "staged");
    expect((await run(status(root))).files).toEqual([
      { path: "a.txt", status: " M", added: 2, removed: 1 },
      { path: "staged", status: "A ", added: 1, removed: 0 },
      { path: "bin", status: "??", added: 0, removed: 0 },
      { path: "new/no-newline", status: "??", added: 2, removed: 0 },
    ]);
  });
});
