// Which scope each method needs, for every method in CONTRACT.md (and the ones only the router has), and that no
// method of the contract is left without a test. The rules are `scopeOf` in host/rpc/scopes.ts.

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, expect, test } from "vite-plus/test";

import { RpcError, type Client } from "./lib/client.ts";
import { Host } from "./lib/host.ts";

const contract = readFileSync(resolve(import.meta.dirname, "../../host/CONTRACT.md"), "utf8");
const METHODS = contract.split(/\r?\n/).flatMap((line) => /^\| `([a-zA-Z]+\.[a-zA-Z]+)` \|/.exec(line)?.[1] ?? []);
/** Routed by the host, but with no row in CONTRACT.md. */
const UNLISTED = ["threads.continueFresh", "platform.checks", "platform.enableTailscaleHttps"];

const READ = `host.hello host.visibility devices.list peers.list settings.get files.list files.read files.search files.symbols
  files.architecture fs.browse git.status git.diff git.branches git.checkpointDiff git.checkpointFiles worktrees.list
  worktrees.inspect worktrees.stored github.items github.choices github.detail github.repo harness.config
  harness.checkUpdate harness.models harness.doctor platform.checks platform.editors skills.list skills.repo skills.catalog
  threads.get threads.entryAttachments threads.toolImage threads.unsubscribe usage.windows intelligence.session
  intelligence.nudge push.subscribe push.unsubscribe`.split(/\s+/);
const ORCHESTRATE = `devices.pair devices.revoke peers.link peers.unlink peers.sync peers.invite settings.set projects.update
  harness.set harness.setModels harness.install harness.signIn harness.signOut platform.enableTailscaleHttps
  platform.openEditor platform.reveal`.split(/\s+/);

function scopeOf(method: string): string {
  if (method.startsWith("replicas.")) return "orchestrate";
  if (method.startsWith("terminal.")) return "terminal";
  if (ORCHESTRATE.includes(method)) return "orchestrate";
  return READ.includes(method) ? "read" : "write";
}

const ALL = [...METHODS, ...UNLISTED];
const SCOPES = ["read", "write", "terminal", "orchestrate"];

let host: Host;
/** A device per scope set: none, and each scope alone. */
const devices: Record<string, Client> = {};
beforeAll(async () => {
  host = await Host.start();
  for (const scope of ["none", ...SCOPES]) {
    const device = await host.pair(`only-${scope}`, scope === "none" ? [] : [scope]);
    devices[scope] = await host.socket(device.token);
  }
});

/** The refusal a call with no parameters meets, or nothing when it got past the scope check. */
async function forbidden(client: Client, method: string): Promise<string | undefined> {
  try {
    await client.call(method, {});
  } catch (error) {
    if (error instanceof RpcError && error.kind === "forbidden" && error.message.startsWith("This device may not")) {
      expect(error.code).toBe(-32003);
      return error.message;
    }
  }
  return undefined;
}

test("CONTRACT.md lists 122 methods, none twice", () => {
  expect(METHODS).toHaveLength(122);
  expect(new Set(METHODS).size).toBe(METHODS.length);
});

test("a device with no scope is refused every method, by the name of the scope it lacks", async () => {
  for (const method of ALL) {
    expect(await forbidden(devices.none, method)).toBe(`This device may not ${method} (needs the ${scopeOf(method)} scope).`);
  }
});

for (const scope of SCOPES) {
  test(`a device with only ${scope} gets past the check for those methods and no others`, async () => {
    // Methods that would run a real program or reach the machine when given nothing are safe: none of these acts
    // without its parameters, except the reads, `peers.sync` with no peer and `devices.pair`.
    for (const method of ALL) {
      const refused = (await forbidden(devices[scope], method)) !== undefined;
      expect([method, refused]).toEqual([method, scopeOf(method) !== scope]);
    }
  });
}

test("every method in CONTRACT.md is called by some other test", () => {
  const sources = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".test.ts") && name !== "scopes.test.ts")
    .map((name) => readFileSync(join(import.meta.dirname, name), "utf8"))
    .join("\n");
  expect(ALL.filter((method) => !new RegExp(`["'\`]${method.replace(".", "\\.")}["'\`]`).test(sources))).toEqual([]);
});
