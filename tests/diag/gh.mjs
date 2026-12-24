// Temporary: what `gh` costs in the contract suite's environment on a runner.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostEnv, makeFolders } from "../contract/lib/env.ts";

const gh = "C:\\Program Files\\GitHub CLI\\gh.exe";
for (const i of [1, 2]) {
  const t = performance.now();
  spawnSync(gh, ["--version"]);
  console.log("gh --version", i, Math.round(performance.now() - t));
}
async function once(label, extra) {
  const folders = makeFolders(mkdtempSync(join(tmpdir(), "m4code-diag-")));
  const env = { ...hostEnv(folders), GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1", ...extra };
  spawnSync("git", ["init", "-q"], { cwd: folders.work, env });
  const t = performance.now();
  const at = () => Math.round(performance.now() - t);
  const marks = [];
  const child = spawn(gh, ["repo", "view", "--json", "nameWithOwner,url"], { cwd: folders.work, env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => (err += `[${at()}] ${d}`));
  child.on("exit", () => marks.push(`exit ${at()}`));
  await new Promise((done) => child.on("close", done));
  marks.push(`close ${at()}`);
  console.log(label, marks.join(" "), at() > 3000 || label.includes("debug") ? err.slice(0, 1500) : "");
}
await once("debug", { GH_DEBUG: "api", GH_TELEMETRY: "log" });
for (let i = 0; i < 8; i++) {
  await once(`default ${i}`, {});
  await once(`no-telemetry ${i}`, { GH_TELEMETRY: "false" });
}
