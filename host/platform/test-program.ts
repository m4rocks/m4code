/** Stand-ins for command-line programs, for tests that must not run the real ones. */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A program called `name` in `folder` that runs `script` (CommonJS) with the arguments it is given. */
export function testProgram(folder: string, name: string, script: string): string {
  const code = join(folder, `${name}.cjs`);
  writeFileSync(code, script);
  const windows = process.platform === "win32";
  const program = join(folder, windows ? `${name}.cmd` : name);
  writeFileSync(
    program,
    windows ? `@"${process.execPath}" "${code}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${code}" "$@"\n`,
  );
  chmodSync(program, 0o755);
  return program;
}
