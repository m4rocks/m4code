// Temporary: what slows `gh` and PowerShell in the contract suite's environment on a runner.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostEnv, makeFolders } from "../contract/lib/env.ts";

const gh = "C:\\Program Files\\GitHub CLI\\gh.exe";
const ps = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const CIM = "(Get-CimInstance -ClassName Win32_ComputerSystem).PCSystemTypeEx";

function fresh(extra = {}) {
  const folders = makeFolders(mkdtempSync(join(tmpdir(), "m4code-diag-")));
  const env = { ...hostEnv(folders), ...extra };
  spawnSync("git", ["init", "-q"], { cwd: folders.work, env });
  return { env, cwd: folders.work };
}
function timed(program, args, { env, cwd }) {
  const t = performance.now();
  return new Promise((done) => {
    const child = spawn(program, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
    child.on("close", () => done(Math.round(performance.now() - t)));
  });
}
const psRun = (script, extra) => timed(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], fresh(extra));
const ghRun = () => timed(gh, ["repo", "view", "--json", "nameWithOwner,url"], fresh({ GH_PROMPT_DISABLED: "1" }));
const ghRuns = async (label, n) => {
  const all = [];
  for (let i = 0; i < n; i++) all.push(await ghRun());
  console.log(label, "gh ms", all.join(" "));
};

await ghRuns("alone", 5);
console.log("ps exit 0, fresh profile", await psRun("exit 0"));
console.log("ps cim, fresh profile", await psRun(CIM));
console.log("ps cim, fresh profile again", await psRun(CIM));
console.log("ps cim, real profile", await timed(ps, ["-NoProfile", "-Command", CIM], { env: process.env }));
console.log("ps cim, real profile again", await timed(ps, ["-NoProfile", "-Command", CIM], { env: process.env }));
const system = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
console.log("ps cim, fresh, system modules only", await psRun(CIM, { PSModulePath: system }));
console.log("ps cim, fresh, real LOCALAPPDATA", await psRun(CIM, { LOCALAPPDATA: process.env.LOCALAPPDATA }));
console.log("ps cim, fresh, real USERPROFILE and APPDATA", await psRun(CIM, { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE, HOME: process.env.USERPROFILE }));

for (const [label, extra] of Object.entries({ "fresh profiles": {}, "system modules only": { PSModulePath: system } })) {
  const busy = Array.from({ length: 6 }, () => psRun(CIM, extra));
  await new Promise((r) => setTimeout(r, 3000));
  await ghRuns(`beside 6 PowerShells, ${label}`, 6);
  console.log(`the 6 PowerShells, ${label}`, (await Promise.all(busy)).join(" "));
}
