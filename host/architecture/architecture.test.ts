import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { failure, type Failure } from "../base/errors.ts";
import { tempDir } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import * as tree from "../files/components.ts";
import { createArchitecture } from "./architecture.ts";
import { lookup, outline } from "./outline.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };

test("the outline counts imports between siblings, lists files and places a folder", () => {
  const files = ["build.rs", "harness/claude.rs", "harness/runner.rs", "host/rpc.rs", "protocol.rs"];
  const stored = tree.decodeStored({
    components: [
      { id: "host", name: "Host", purpose: "", members: ["host/"] },
      { id: "harness", name: "Harness", purpose: "", members: ["harness/"] },
      { id: "runner", name: "Runner", purpose: "", parent: "harness", members: ["harness/runner.rs"] },
      { id: "claude", name: "Claude", purpose: "", parent: "harness", members: ["harness/claude.rs"] },
      { id: "protocol", name: "Protocol", purpose: "", members: ["protocol.rs"] },
    ],
  });
  const at = (file: string) => files.indexOf(file);
  const uses = (from: string, to: string) => ({ from: at(from), to: at(to), line: 1, specifier: "" });
  const scan = {
    files,
    symbols: [],
    imports: [
      uses("host/rpc.rs", "harness/runner.rs"),
      uses("host/rpc.rs", "harness/claude.rs"),
      uses("harness/runner.rs", "protocol.rs"),
      uses("harness/claude.rs", "harness/runner.rs"),
      uses("build.rs", "host/rpc.rs"),
    ],
    truncated: false,
    skipped: 0,
    components: [],
    owners: [],
    project: "",
    job: null,
  };
  const resolved = tree.resolve(stored, files);
  const all = outline(scan, resolved, null, true);
  const find = (id: string) => all.components.find((component) => component.id === id)!;
  // Two host imports land in the harness subtree: one arrow of two at the top level.
  expect(find("host").dependsOn).toEqual([{ id: "harness", imports: 2 }]);
  expect(find("harness").dependsOn).toEqual([{ id: "protocol", imports: 1 }]);
  expect(find("harness").usedBy).toEqual([{ id: "host", imports: 2 }]);
  expect(find("harness").files).toBe(2);
  // Inside the harness, claude imports the runner; the unassigned build.rs adds no arrow.
  expect(find("claude").dependsOn).toEqual([{ id: "runner", imports: 1 }]);
  expect(find("runner").parent).toBe("harness");
  expect([all.unassignedFiles, all.unassigned]).toEqual([1, ["build.rs"]]);
  const one = outline(scan, resolved, tree.indexOf(resolved, "harness"), true);
  expect(one.components.map((component) => component.id)).toEqual(["harness", "runner", "claude"]);
  expect(one.components[1]?.ownFiles).toEqual(["harness/runner.rs"]);
  expect(one.unassigned).toBeUndefined();
  // A folder spanning two sub-components is held by their parent, not by whichever file sorts first.
  const folder = lookup(scan, resolved, "harness")!;
  expect([folder.components, folder.chain, folder.component?.id]).toEqual([["claude", "runner"], ["harness"], "harness"]);
  expect(lookup(scan, resolved, "harness/claude.rs")?.chain).toEqual(["harness", "claude"]);
  expect(lookup(scan, resolved, "missing")).toBe(null);
});

const REPLY = '{"components":[{"name":"App","purpose":"The app.","members":["app/"]},{"name":"Lib","members":["lib/"]}]}';

/** A project with two folders, and a host whose architecture model says what `reply` does. */
async function setup() {
  let reply: Effect.Effect<string, Failure> = Effect.succeed(REPLY);
  const prompts: string[] = [];
  const h = await testHost({ outside: { complete: (_model, _system, prompt) => (prompts.push(prompt), reply) } });
  const root = tempDir();
  for (const folder of ["app", "lib"]) mkdirSync(join(root, folder));
  writeFileSync(join(root, "app", "main.ts"), 'import { help } from "../lib/help";\nexport function main() {}\n');
  writeFileSync(join(root, "lib", "help.ts"), "export function help() {}\n");
  h.host.db.addProject(root, "demo", true);
  const architecture = createArchitecture(h.host);
  const client = h.client();
  const call = (method: string, params: object) => Effect.runPromise(architecture.methods(client, method, { root, ...params }));
  const refusal = (method: string, params: object) =>
    Effect.runPromise(Effect.flip(architecture.methods(client, method, { root, ...params })));
  const jobs = () => h.events.flatMap((event) => (event.type === "architecture" ? [event.job] : []));
  const model = () => expect(h.host.settings.set([["architecture_model", { harness: "claude", id: "m" }]], false)).toBe(null);
  const mapped = async () => {
    model();
    await call("architecture.derive", {});
    await vi.waitFor(() => expect(jobs().at(-1)?.state).toBe("finished"), WAIT);
  };
  const thread = h.add({ cwd: root });
  const tool = (name: string, args: unknown = {}) => Effect.runPromise(architecture.tool(thread.id, name, args));
  const toolRefusal = (name: string, args: unknown = {}) =>
    Effect.runPromise(Effect.flip(architecture.tool(thread.id, name, args))).then((error) => error.message);
  const answer = (next: Effect.Effect<string, Failure>) => (reply = next);
  return { h, root, architecture, call, refusal, jobs, model, mapped, tool, toolRefusal, answer, prompts };
}

test("mapping asks the model once per project and keeps what it proposes", async () => {
  const s = await setup();
  expect(await s.refusal("architecture.derive", {})).toMatchObject({
    code: "failed",
    message: "Choose an architecture model in Settings → Sessions first.",
  });
  s.model();
  expect(await s.refusal("architecture.derive", { component: "nope" })).toMatchObject({ code: "not_found" });
  let finish: (reply: string) => void = () => undefined;
  s.answer(Effect.callback<string>((resume) => void (finish = (reply) => resume(Effect.succeed(reply)))));
  expect(await s.call("architecture.derive", {})).toBe(null);
  expect(s.jobs()).toEqual([{ state: "running", component: null }]);
  expect(await s.refusal("architecture.derive", {})).toMatchObject({ code: "conflict" });
  const scan = { files: ["app/main.ts", "lib/help.ts"], components: [] };
  expect(s.architecture.attach(s.root, scan as never).job).toEqual({ state: "running", component: null });
  await vi.waitFor(() => expect(s.prompts).toHaveLength(1), WAIT);
  expect(s.prompts[0]).toContain("app/");
  finish(REPLY);
  await vi.waitFor(() => expect(s.jobs().at(-1)).toEqual({ state: "finished", component: null }), WAIT);
  const attached = s.architecture.attach(s.root, scan as never);
  expect(attached.components.map((component) => component.id)).toEqual(["app", "lib"]);
  expect([attached.owners, attached.job]).toEqual([[0, 1], null]);
  expect(attached.project).not.toBe("");
});

test("a mapping that fails says why and frees the project", async () => {
  const s = await setup();
  s.model();
  s.answer(Effect.fail(failure("the model is down")));
  await s.call("architecture.derive", {});
  await vi.waitFor(
    () => expect(s.jobs().at(-1)).toEqual({ state: "failed", component: null, message: "the model is down" }),
    WAIT,
  );
  s.answer(Effect.succeed("no json"));
  await s.call("architecture.derive", {});
  await vi.waitFor(
    () => expect(s.jobs().at(-1)).toMatchObject({ state: "failed", message: "The model's reply held no JSON." }),
    WAIT,
  );
});

test("agents read the map of their own project", async () => {
  const s = await setup();
  expect(await Effect.runPromise(s.architecture.hasMap(s.root))).toBe(false);
  expect(await s.toolRefusal("architecture_map")).toBe(
    "This project has no architecture map yet. The user can map it in m4code's Architecture pane.",
  );
  await s.mapped();
  expect(await Effect.runPromise(s.architecture.hasMap(s.root))).toBe(true);
  expect(await Effect.runPromise(s.architecture.hasMap(join(s.root, "nowhere")))).toBe(false);
  const whole = JSON.parse(await s.tool("architecture_map", { component: "" })) as { components: { id: string }[] };
  expect(whole.components.map((component) => component.id)).toEqual(["app", "lib"]);
  expect(whole.components[0]).not.toHaveProperty("ownFiles");
  expect(await s.tool("architecture_map", { component: "lib" })).toContain("lib/help.ts");
  expect(await s.toolRefusal("architecture_map", { component: "gone" })).toBe(
    "No component gone. architecture_map lists the ids.",
  );
  expect(JSON.parse(await s.tool("architecture_lookup", { path: " ./app\\main.ts " }))).toMatchObject({ chain: ["app"] });
  expect(await s.toolRefusal("architecture_lookup", {})).toBe("Give a path relative to the project root.");
  expect(await s.toolRefusal("architecture_lookup", { path: "../x" })).toBe("../x is not a scanned source file or folder.");
});

test("renaming and moving are kept, and bad ones refused", async () => {
  const s = await setup();
  await s.mapped();
  expect(await s.call("architecture.rename", { component: "lib", name: "  Shared  code " })).toBe(null);
  expect(await s.call("architecture.assign", { component: "lib", path: "app/main.ts" })).toBe(null);
  expect(await s.tool("architecture_lookup", { path: "app/main.ts" })).toContain('"Shared code"');
  for (const [method, params, message] of [
    ["architecture.rename", { component: "lib" }, "Name a component and its new name."],
    ["architecture.assign", { path: "a" }, "Name a component and a path."],
    ["architecture.rename", { component: "gone", name: "x" }, "That component is no longer in the map."],
    ["architecture.rename", { component: "lib", name: " " }, "Give the component a name."],
    ["architecture.assign", { component: "lib", path: "nope.ts" }, "That path is not a scanned file or folder."],
    ["architecture.destroy", {}, "architecture.destroy is not available yet."],
  ] as const) {
    expect(await s.refusal(method, params)).toMatchObject({ message });
  }
  const system = process.platform === "win32" ? (process.env["SystemRoot"] ?? "C:\\Windows") : "/usr";
  expect(await s.refusal("architecture.export", { root: system })).toMatchObject({ code: "forbidden" });
});

test("the map is exported into the project, and never through a link that leads out of it", async () => {
  const s = await setup();
  await s.mapped();
  expect(await s.call("architecture.export", {})).toEqual({ path: ".m4code/architecture.json" });
  const written = readFileSync(join(s.root, ".m4code", "architecture.json"), "utf8");
  expect(written.endsWith("}\n")).toBe(true);
  expect(JSON.parse(written)).toMatchObject({ unassignedFiles: 0, unassigned: [] });

  const linked = await setup();
  await linked.mapped();
  const outside = tempDir();
  // A junction needs no privilege on Windows.
  symlinkSync(outside, join(linked.root, ".m4code"), "junction");
  expect(await linked.refusal("architecture.export", {})).toMatchObject({
    code: "failed",
    message: "Could not write the map: .m4code leads out of the project.",
  });
  expect(existsSync(join(outside, "architecture.json"))).toBe(false);
});
