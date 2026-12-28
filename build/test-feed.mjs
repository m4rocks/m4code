/**
 * Tries an update end to end on a spike build: packages "m4code Spike" 0.0.1, which trusts a throwaway key and a feed
 * on this machine, packages 0.0.2, signs it with that key and serves both until stopped.
 *
 *   node build/test-feed.mjs
 */
import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { testKey } from "../host/update/test-sign.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const address = "http://127.0.0.1:8797";
const key = testKey();
const mac = process.platform === "darwin";

function pack(version) {
  const env = { ...process.env, M4CODE_UPDATE_ENDPOINT: `${address}/latest.json`, M4CODE_UPDATE_KEY: key.publicKey };
  const args = [join(root, "build/package.mjs"), "--spike", "--version", version];
  const done = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  if (done.status !== 0) process.exit(done.status ?? 1);
}
pack("0.0.1");
pack("0.0.2");

const file = join(root, "release/spike-0.0.2", mac ? "m4code-spike_0.0.2_aarch64.app.tar.gz" : "m4code-spike_0.0.2_x64-setup.exe");
const target = mac ? "darwin-aarch64" : "windows-x86_64";
const feed = JSON.stringify({ version: "0.0.2", platforms: { [target]: { url: `${address}/update`, signature: key.sign(readFileSync(file), "0.0.2") } } });
createServer((request, response) => {
  if (request.url === "/latest.json") return response.end(feed);
  if (request.url === "/update") return createReadStream(file).pipe(response);
  response.writeHead(404).end();
}).listen(8797, "127.0.0.1", () => console.log(`Serving 0.0.2. The app to start is in ${join(root, "release/spike-0.0.1")}.`));
