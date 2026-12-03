import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Subagents, launchedInBackground } from "./subagents.mjs";

const title = (name, input) => (name === "Bash" ? input.description || input.command : name === "Read" ? `Read ${input.file_path}` : name);

// The messages Claude Code sent for a subagent it started in the background, as a probe of the SDK recorded them.
test("a background subagent's steps show in its call until its notification ends it", () => {
  const agents = new Subagents(title);
  agents.start("toolu_agent");
  assert.deepEqual(agents.task({ subtype: "task_started", task_id: "a1", tool_use_id: "toolu_agent", task_type: "local_agent", is_backgrounded: true }), { id: "toolu_agent" });
  assert.equal(launchedInBackground("Async agent launched successfully.", { isAsync: true, status: "async_launched" }), true);
  assert.equal(launchedInBackground("The files are a and b.", undefined), false);
  assert.deepEqual(agents.running(), [{ id: "toolu_agent", task: "a1" }]);

  const step = { type: "assistant", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls", description: "List files" } }] } };
  assert.equal(agents.message(step), "toolu_agent");
  const failed = { type: "user", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "tool_result", tool_use_id: "toolu_ls", is_error: true, content: "<tool_use_error>No such file</tool_use_error>" }] } };
  assert.equal(agents.message(failed), "toolu_agent");
  const said = { type: "assistant", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "text", text: "The folder is empty." }] } };
  assert.equal(agents.message(said), "toolu_agent");
  assert.equal(agents.content("toolu_agent"), "▸ List files\n  ✗ No such file\nThe folder is empty.");

  // Another task's events and an unknown parent's messages are not this call's.
  assert.equal(agents.task({ subtype: "task_started", task_id: "s1", task_type: "local_bash" }), null);
  assert.equal(agents.message({ ...said, parent_tool_use_id: "toolu_other" }), null);

  assert.deepEqual(agents.task({ subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_agent", status: "completed", summary: "Agent finished" }), { id: "toolu_agent", ended: "completed" });
  assert.deepEqual(agents.running(), []);
});

test("a subagent started inside a subagent shows in the top-level call", () => {
  const agents = new Subagents(title);
  agents.start("toolu_top");
  agents.message({ type: "assistant", parent_tool_use_id: "toolu_top", message: { content: [{ type: "tool_use", id: "toolu_inner", name: "Agent", input: { description: "Look deeper" } }] } });
  assert.equal(agents.message({ type: "assistant", parent_tool_use_id: "toolu_inner", message: { content: [{ type: "tool_use", id: "r", name: "Read", input: { file_path: "a.rs" } }] } }), "toolu_top");
  assert.equal(agents.content("toolu_top"), "▸ Agent\n▸ Read a.rs");
  agents.forget("toolu_top");
  assert.equal(agents.rootOf("toolu_inner"), null);
});

test("a foreground subagent moved to the background keeps running, and its result follows its steps", () => {
  const agents = new Subagents(title);
  agents.start("toolu_agent");
  agents.task({ subtype: "task_started", task_id: "a1", tool_use_id: "toolu_agent", task_type: "local_agent", is_backgrounded: false });
  assert.deepEqual(agents.running(), []);
  agents.task({ subtype: "task_updated", task_id: "a1", patch: { is_backgrounded: true } });
  assert.deepEqual(agents.running(), [{ id: "toolu_agent", task: "a1" }]);
  agents.message({ type: "assistant", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "tool_use", id: "x", name: "Read", input: { file_path: "a.rs" } }] } });
  assert.equal(agents.content("toolu_agent", "Line 12 is wrong."), "▸ Read a.rs\n\nLine 12 is wrong.");
});

test("a custom subagent's log written by the mod shows while it runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "m4code-subagents-test-"));
  try {
    const agents = new Subagents(title);
    agents.start("toolu_agent");
    agents.task({ subtype: "task_started", task_id: "a1", tool_use_id: "toolu_agent", task_type: "local_agent", is_backgrounded: true });
    assert.deepEqual(await agents.readLive(dir), [], "no log yet");
    await writeFile(join(dir, "a1.log"), "Codex on gpt-6, read-only\n\n▸ Read src/a.rs\n");
    assert.deepEqual(await agents.readLive(dir), ["toolu_agent"]);
    assert.deepEqual(await agents.readLive(dir), [], "an unchanged log is not shown again");
    assert.equal(agents.content("toolu_agent"), "Codex on gpt-6, read-only\n\n▸ Read src/a.rs");
    // The agent's step reaches the SDK only once it ended; the log stays what the call shows, the report after it.
    agents.message({ type: "assistant", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "text", text: "All good." }] } });
    agents.task({ subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_agent", status: "completed" });
    assert.equal(agents.content("toolu_agent"), "Codex on gpt-6, read-only\n\n▸ Read src/a.rs\n\nAll good.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
