import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "vite-plus/test";

import { commitAll, repo, tempDir } from "./git/test-repo.ts";
import { worktreeStore } from "./git/worktree.ts";

const electron = createRequire(import.meta.url)("electron") as string;
const archive = join(
  dirname(electron),
  process.platform === "darwin" ? "../Resources/default_app.asar" : "resources/default_app.asar",
);

/** The desktop app's host is Electron run as Node, whose own `fs` takes an `.asar` for a folder and keeps it open.
 * Everything before the deletion looks at the archive first, as a session's Files and Changes do. */
const SCRIPT = `
import { join } from "node:path";
import { Effect } from "effect";
import * as entries from "./files/entries.ts";
import { reviewDiff } from "./git/review.ts";
import { worktreeSide } from "./git/sides.ts";
import { status } from "./git/status.ts";
import { deleteUnlisted } from "./git/worktree.ts";
const [main, store, tree] = process.argv.slice(1);
const access = { allows: () => true, roots: () => [] };
const file = join(main, "new.asar");
const run = (effect) => Effect.runPromise(effect).catch((error) => error.message);
const said = {
  binary: (await run(entries.readFile(file))).binary,
  side: (await worktreeSide(file)).kind,
  changed: (await run(status(main))).files.map((changed) => changed.path),
  reviewed: (await run(reviewDiff(main, null))).map((diff) => diff.path),
  copied: await run(entries.copyInto(access, file, tree)),
  removed: (await run(entries.deleteEntry(access, file))) ?? null,
  deleted: await run(deleteUnlisted(store, tree)),
};
console.log(JSON.stringify(said));
`;

test("under Electron, a folder with an .asar in it is read as files and deleted whole", async () => {
  const main = await repo(join(tempDir(), "main"));
  writeFileSync(join(main, "a.txt"), "a");
  await commitAll(main, "one");
  copyFileSync(archive, join(main, "new.asar"));
  const store = worktreeStore(tempDir());
  const tree = join(store, "main-1", "wt");
  mkdirSync(join(tree, "resources"), { recursive: true });
  copyFileSync(archive, join(tree, "resources", "default_app.asar"));
  // The script's imports resolve from the folder it runs in.
  const { stdout } = await promisify(execFile)(
    electron,
    ["--input-type=module", "-e", SCRIPT, "--", main, store, tree],
    { cwd: import.meta.dirname, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
  );

  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
    binary: true,
    side: "binary",
    changed: ["new.asar"],
    reviewed: ["new.asar"],
    copied: join(tree, "new.asar"),
    removed: null,
    deleted: "Deleted the folder wt.",
  });
  expect(existsSync(join(main, "new.asar"))).toBe(false);
  expect(existsSync(tree)).toBe(false);
});
