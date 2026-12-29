import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { expect, test } from "vite-plus/test";

/**
 * The steps every component is drawn on. `theme.css` holds the text sizes and corners; spacing is Tailwind's own scale
 * without its odd halves, and icons come in four sizes. A length outside them is a mistake unless it is named here.
 */
const RULES: [what: string, pattern: RegExp][] = [
  ["a text size in pixels (use text-2xs … text-3xl)", /(?<![\w-])text-\[[\d.]+px\]/g],
  ["an icon or box size in pixels (use size-3, size-3.5, size-4, size-5)", /(?<![\w-])size-\[[\d.]+px\]/g],
  ["a corner in pixels (use rounded-xs … rounded-2xl)", /(?<![\w-])rounded(?:-[a-z]{1,2})?-\[[\d.]+px\]/g],
  ["spacing in pixels (use the spacing steps)", /(?<![\w-])-?(?:[pm][xytblrse]?|gap(?:-[xy])?|space-[xy])-\[[\d.]+px\]/g],
  ["spacing between two steps (use 3 or 4)", /(?<![\w-])-?(?:[pm][xytblrse]?|gap(?:-[xy])?|space-[xy])-(?:3\.5|4\.5)(?![\w.])/g],
  ["an icon between two sizes (use 12, 14, 16 or 20)", /(?<=\bsize=\{)(?!(?:1|12|14|16|20)\})[\d.]+(?=\})/g],
];

const EXEMPT = new Set([
  // Drawn on a canvas that zooms, so its lengths are not screen pixels.
  "src/architecture/ComponentGraph.tsx",
  // The thumb fits its track, and the arrow its tip.
  "src/ui/switch.tsx",
  "src/ui/tooltip.tsx",
]);

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src/*.tsx"], { encoding: "utf8" })
  .split(/\r?\n/)
  .filter((file) => file !== "" && !file.includes(".test.") && !EXEMPT.has(file) && existsSync(file));

test("every component draws on the shared scale", () => {
  expect(files.length).toBeGreaterThan(100);
  const found: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) continue;
      for (const [what, pattern] of RULES) {
        for (const match of line.matchAll(pattern)) found.push(`${file}:${index + 1} ${match[0]}: ${what}`);
      }
    }
  }
  expect(found).toEqual([]);
});
