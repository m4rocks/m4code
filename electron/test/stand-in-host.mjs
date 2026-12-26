// A stand-in for the host that keeps the parent/child contract, for the supervisor's tests.
// Usage: node stand-in-host.mjs <state file> <mode>...
// Each start takes the next mode; the last one repeats.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [state, ...modes] = process.argv.slice(2);
let starts = 0;
try {
  starts = Number(readFileSync(state, "utf8").split("\n")[0]);
} catch {
  // The first start.
}
writeFileSync(state, `${starts + 1}\n${process.pid}`);
const mode = modes[Math.min(starts, modes.length - 1)];
const tell = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (mode === "refuse" || mode === "badargs") {
  tell({ m4code: "error", message: "no room" });
  process.exitCode = mode === "badargs" ? 2 : 1;
} else if (mode === "attach") {
  tell({ m4code: "attach", url: "ws://127.0.0.1:1/ws" });
  process.exitCode = 1;
} else if (mode !== "silent") {
  console.log("noise a parent ignores");
  tell({ m4code: "ready", url: `ws://127.0.0.1:${starts + 1}/ws`, http: "http://127.0.0.1:1", pid: process.pid });
  tell({ m4code: "notify", threadId: null, title: "t", body: "b", kind: "finished" });
  if (mode === "crash") setTimeout(() => process.exit(3), 30);
  if (mode === "tree") {
    // A grandchild that would outlive a host that was only killed itself.
    // The host runs detached, with no console: without `windowsHide`, Windows opens a window for the grandchild.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    writeFileSync(`${state}.child`, String(child.pid));
    process.stdin.resume();
    setInterval(() => {}, 1000);
  } else {
    createInterface({ input: process.stdin })
      .on("line", (line) => {
        if (JSON.parse(line).m4code === "prepareUpdate") tell({ m4code: "update", error: mode === "busy" ? "busy" : null });
      })
      .on("close", () => process.exit(0));
  }
} else {
  setInterval(() => {}, 1000);
}
