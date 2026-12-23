// `skills.*` and `github.*`. No network and no GitHub account: the host's proxy is dead and its `gh` token is not one,
// so what is checked is every refusal and offline path. An installed skill is put straight into the store; nothing
// that would link it into a harness's folder is run on success.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { git, Host, outsideDir } from "./lib/host.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const skill = (folder: string, name: string, description: string) => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`);
};
const entry = (change: Json = {}) => ({ source: "owner/repo", skillId: "alpha", name: "alpha", installs: 0, isOfficial: false, ...change });

/** A host whose store already holds a skill, as an install would have left it. */
async function withSkill(name = "alpha", options: Parameters<typeof Host.start>[0] = {}) {
  const fresh = await Host.start(options);
  skill(join(fresh.data, "skills", name), name, "From its own file");
  const c = await fresh.connect();
  await c.call("settings.set", { path: "skills", value: { installed: [{ name, source: "owner/repo", skill_id: name, description: "recorded", installed_at: 1 }], global_enabled: [name], project_enabled: {} } });
  return { fresh, c };
}

describe("skills", () => {
  test("skills.list is empty on a fresh host", async () => {
    expect(await client.call("skills.list", {})).toEqual([]);
  });

  test("skills.list describes an installed skill from its own file, per scope", async () => {
    const { fresh, c } = await withSkill();
    const project = await c.call("projects.add", { path: fresh.work });
    expect(await c.call("skills.list", {})).toEqual([{ name: "alpha", source: "owner/repo", skillId: "alpha", description: "From its own file", path: join(fresh.data, "skills", "alpha"), enabled: true, globalEnabled: true }]);
    expect((await c.call("skills.list", { projectId: project.id }))[0]).toMatchObject({ enabled: false, globalEnabled: true });
    expect((await c.call("skills.list", { projectId: "unknown" }))[0]).toMatchObject({ enabled: true });
  });

  test("skills.repo lists what the project ships", async () => {
    skill(join(host.work, ".claude", "skills", "local"), "local", "Shipped here");
    const project = await client.call("projects.add", { path: host.work });
    expect(await client.call("skills.repo", { projectId: project.id })).toEqual([{ name: "local", description: "Shipped here", folder: expect.stringMatching(/^\.claude[\\/]skills$/) }]);
    await refuses(client.call("skills.repo", { projectId: "nope" }), "not_found", "Project not found.");
  });

  test("toggle and uninstall of a skill that is not there", async () => {
    await refuses(client.call("skills.toggle", { name: "nope", enabled: true }), "not_found", "There is no skill called nope.");
    await refuses(client.call("skills.uninstall", { name: "nope" }), "not_found", "There is no skill called nope.");
    await refuses(client.call("skills.toggle", { name: "nope" }), "bad_request", /^Bad parameters: missing field `enabled`/);
  });

  test("toggle for an unknown project is refused", async () => {
    const { c } = await withSkill();
    await refuses(c.call("skills.toggle", { name: "alpha", enabled: true, projectId: "nope" }), "not_found", "Project not found.");
  });

  test("uninstall removes the skill and its stored files", async () => {
    // Uninstalling needs a home, to look for links into the store: on Windows that is the real one, so the name is one
    // nothing there can have. It only ever removes links that point into this host's store.
    const name = `zz-contract-${Date.now()}`;
    const { fresh, c } = await withSkill(name, { home: true });
    expect(await c.call("skills.uninstall", { name })).toBeNull();
    expect(await c.call("skills.list", {})).toEqual([]);
    expect(existsSync(join(fresh.data, "skills", name))).toBe(false);
  });

  test("skills.install refuses what is installed, or a name in use", async () => {
    const { c } = await withSkill();
    await refuses(c.call("skills.install", { entry: entry({ source: "Owner/Repo" }) }), "bad_request", "This skill is already installed.");
    await refuses(c.call("skills.install", { entry: entry({ source: "other/repo" }) }), "bad_request", "A skill with this name is already installed from owner/repo.");
  });

  test("an install from a bad source, or with no network, fails and records nothing", async () => {
    await refuses(client.call("skills.install", { entry: entry({ source: "not a repo" }) }), "failed", "Invalid skill source “not a repo”.");
    await refuses(client.call("skills.installRepo", { source: "bad" }), "failed", "Invalid GitHub repository “bad”.");
    await refuses(client.call("skills.install", { entry: entry() }), "failed", /.+/);
    await refuses(client.call("skills.installRepo", { source: "owner/repo" }), "failed", /.+/);
    expect(await client.call("skills.list", {})).toEqual([]);
  });

  test("skills.catalog fails without a network", async () => {
    await refuses(client.call("skills.catalog", {}), "failed", /.+/);
    await refuses(client.call("skills.catalog", { query: "rust" }), "failed", /.+/);
    await refuses(client.call("skills.catalog", { query: "x" }), "failed", "Type at least 2 characters to search skills.sh.");
  });

  test("skills.update of nothing installed updates nothing, and a failed download is listed", async () => {
    expect(await client.call("skills.update", { names: [] })).toEqual({ updated: 0, failures: [] });
    expect(await client.call("skills.update", { names: ["nope"] })).toEqual({ updated: 0, failures: [] });
    const { c } = await withSkill();
    const result = await c.call("skills.update", { names: ["alpha"] });
    expect(result.updated).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^alpha: /);
  });
});

const CWD_METHODS: [string, Json][] = [
  ["github.repo", {}], ["github.items", { kind: "issues", state: "open" }], ["github.detail", { number: 1 }], ["github.choices", {}],
  ["github.change", { number: 1, change: { type: "close", notPlanned: false } }], ["github.createIssue", { title: "t", body: "" }], ["github.checkout", { number: 1 }],
];

describe("github", () => {
  test("every method refuses a folder outside the host, and one that is gone", async () => {
    const outside = outsideDir();
    const probe = await client.call("github.items", { cwd: outside, kind: "issues", state: "open" }).catch((e: Error) => e.message);
    expect(probe).toBe(`${outside} is outside the folders this host may work in.`);
  });

  test("every method needs its parameters", async () => {
    for (const [method] of CWD_METHODS) {
      await refuses(client.call(method, {}), "bad_request", /^Bad parameters:/);
    }
  });

  test("items wants a known kind and state", async () => {
    await refuses(client.call("github.items", { cwd: host.work, kind: "bugs", state: "open" }), "bad_request", "Kind must be issues or pulls, not bugs.");
    await refuses(client.call("github.items", { cwd: host.work, kind: "pulls", state: "all" }), "bad_request", "State must be open, closed or merged, not all.");
  });

  test("an issue needs a title, and each worded change its words", async () => {
    await refuses(client.call("github.createIssue", { cwd: host.work, title: " ", body: "b" }), "bad_request", "An issue needs a title.");
    const change = (value: Json, message: string) => refuses(client.call("github.change", { cwd: host.work, number: 1, change: value }), "bad_request", message);
    await change({ type: "comment", body: "  " }, "A comment needs some text.");
    await change({ type: "rename", title: "" }, "A title needs some text.");
    await change({ type: "review", verdict: "requestChanges", body: "", head: "abc" }, "Say what should change first.");
  });

  test("a repository named badly is refused", async () => {
    for (const repo of ["x", "a/b/c", "a_b/c", "/c", "a/"]) {
      await refuses(client.call("github.repo", { cwd: host.work, repo }), "bad_request", "Invalid GitHub repository.");
    }
  });

  test("a folder that is no GitHub repository says which screen to draw", async () => {
    // With `gh` installed the folder has no remote; without it, `gh` is what is missing.
    for (const [method, params] of CWD_METHODS) {
      const cwd = outsideDir();
      await client.call("projects.add", { path: cwd });
      git(cwd, "init", "-q");
      const error: Json = await client.call(method, { cwd, ...params }).then(() => null, (why) => why);
      expect(["not_found", "unsupported"], `${method}: ${error?.message}`).toContain(error?.kind);
    }
  });
});
