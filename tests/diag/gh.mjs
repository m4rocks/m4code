// Temporary: what slows `gh` and PowerShell in the contract suite's environment on a runner.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostEnv, makeFolders } from "../contract/lib/env.ts";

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
// Which of the runner's own variables, put back into the test environment, make PowerShell quick again.
const base = fresh().env;
const lower = new Map(Object.keys(base).map((key) => [key.toLowerCase(), key]));
const differing = Object.keys(process.env).filter((key) => process.env[key] !== base[lower.get(key.toLowerCase())]);
async function trial(keys) {
  const { env, cwd } = fresh();
  for (const key of keys) {
    delete env[lower.get(key.toLowerCase())];
    env[key] = process.env[key];
  }
  const ms = await timed(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", CIM], { env, cwd });
  console.log("trial ms", ms, keys.length, keys.length < 12 ? keys.join(",") : "");
  return ms;
}
console.log("differing", differing.join(","));
const slow = await trial([]);
const fast = await trial(differing);
let need = differing;
let parts = 2;
while (fast < slow / 3 && need.length > 1 && parts <= need.length) {
  const size = Math.ceil(need.length / parts);
  const chunks = Array.from({ length: Math.ceil(need.length / size) }, (_, i) => need.slice(i * size, (i + 1) * size));
  let narrowed = false;
  for (const chunk of chunks) {
    for (const candidate of [chunk, need.filter((key) => !chunk.includes(key))]) {
      if (candidate.length === 0 || candidate.length === need.length) continue;
      if ((await trial(candidate)) < slow / 3) {
        need = candidate;
        parts = 2;
        narrowed = true;
        break;
      }
    }
    if (narrowed) break;
  }
  if (!narrowed) parts *= 2;
}
console.log("needed", need.join(","));
await trial(need);
await trial(need);
