/** The host process. The desktop app starts it as a child; `m4code --host` runs the same file alone. */
import { selfcheck } from "./selfcheck.ts";

if (process.argv.includes("--selfcheck")) {
  const report = await selfcheck();
  console.log(JSON.stringify(report));
  process.exit(report["terminal"] === "ok" ? 0 : 1);
}
