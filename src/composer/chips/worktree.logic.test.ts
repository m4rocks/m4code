import { describe, expect, it } from "vite-plus/test";

import { nameProblem, removalQuestion, switchQuestion } from "./worktree.logic";

const left = (files: number, unpushed: number, createdByM4code = true) => ({
  folder: "/wt/fix",
  files,
  unpushed,
  createdByM4code,
  running: null,
});

describe("removalQuestion", () => {
  it("says what is deleted and only turns red for files", () => {
    const clean = removalQuestion(left(0, 0));
    expect([clean.title, clean.confirm, clean.danger]).toEqual(["Remove worktree fix?", "Remove", false]);
    expect(clean.body).toContain("no uncommitted files");

    const dirty = removalQuestion(left(2, 1));
    expect(dirty.body).toContain("2 uncommitted files will be deleted");
    expect(dirty.body).toContain("1 commit that no remote branch has stays");
    expect([dirty.confirm, dirty.danger]).toEqual(["Remove and discard", true]);

    const ahead = removalQuestion(left(0, 3));
    expect(ahead.body).toContain("3 commits that no remote branch has stay");
    expect(ahead.danger).toBe(false);
  });

  it("names the folder of a worktree m4code did not make, and keeps its branch", () => {
    const body = removalQuestion(left(0, 0, false)).body;
    expect(body).toContain("/wt/fix");
    expect(body).toContain("branch will be kept");
  });
});

describe("switchQuestion", () => {
  it("counts the files that stay behind", () => {
    expect(switchQuestion(1, "main checkout", "bright-fox").body).toMatch(/^1 uncommitted file stays in main checkout\./);
    expect(switchQuestion(4, "fix", "main checkout").body).toMatch(/^4 uncommitted files stay in fix\./);
  });
});

describe("nameProblem", () => {
  it("takes what git and the host take", () => {
    expect(nameProblem("")).toBeNull();
    expect(nameProblem("fix-login_2")).toBeNull();
    expect(nameProblem("-x")).not.toBeNull();
    expect(nameProblem("main")).not.toBeNull();
    expect(nameProblem("Main")).not.toBeNull();
    expect(nameProblem("has space")).not.toBeNull();
    expect(nameProblem("a/b")).not.toBeNull();
  });
});
