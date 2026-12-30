import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, test } from "vite-plus/test";

import { Host } from "./lib/host.ts";

const PASSWORD = "correct-horse-battery-9";

/** Every file under `folder` whose bytes hold the password: the database, its log, the host's logs and request files. */
const holding = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => existsSync(path) && readFileSync(path).includes(PASSWORD));

// Against the system's own sudo, which refuses this password, or on a machine that asks for none runs the command.
test.skipIf(process.platform === "win32" || !existsSync("/usr/bin/sudo"))("a password the user types is nowhere in the host's data or in the agent's answer", async () => {
  const host = await Host.start();
  const client = await host.connect();
  const thread = await client.chat(host.work, "hello", { permission: "auto" });
  await client.busy(thread.id);
  const helper = host.mcp(thread.id);
  const asked = helper.tool("run_as_admin", { reason: "To look", command: ["sh", "-c", "cat; ps -o args= -p $PPID"] });
  const cards = () => (client.states[thread.id]?.pending ?? []).filter((one: { kind: string }) => one.kind === "question");
  await client.until("the card", () => cards().length === 1);
  const respond = { threadId: thread.id, requestId: cards()[0].id, answers: { answer: PASSWORD }, commandId: "secret-1" };
  await client.call("question.respond", respond);
  // The client sends it again after a dropped connection.
  await client.call("question.respond", respond);
  const answered = await asked;
  expect(answered.text).toMatch(/sudo did not accept the password|PASSED \(exit 0/);
  expect(answered.text).not.toContain(PASSWORD);
  await client.until("the card to close", () => cards().length === 0);
  await client.release(thread.id);
  await client.until("the turn to end", () => client.status(thread.id) === "idle");
  expect(JSON.stringify(client.states)).not.toContain(PASSWORD);

  expect(holding(host.data)).toEqual([]);
  // Not as a hash either, from which a short one could be guessed.
  const db = new DatabaseSync(join(host.data, "state.sqlite"), { readOnly: true });
  expect(db.prepare("SELECT method FROM command_receipts WHERE command_id = 'secret-1'").all()).toEqual([]);
  db.close();
  await helper.close();
});

test("a key the user types reaches its command and is nowhere in the host's data or in the agent's answer", async () => {
  const host = await Host.start();
  const client = await host.connect();
  const thread = await client.chat(host.work, "hello", { permission: "auto" });
  await client.busy(thread.id);
  const helper = host.mcp(thread.id);
  const script = 'const key = require("node:fs").readFileSync(0, "utf8"); console.log(key, Buffer.from(key).toString("hex")); process.exit(key.length)';
  const asked = helper.tool("run_with_secret", { label: "API key", reason: "To publish", command: [process.execPath, "-e", script] });
  const cards = () => (client.states[thread.id]?.pending ?? []).filter((one: { kind: string }) => one.kind === "question");
  await client.until("the card", () => cards().length === 1);
  await client.call("question.respond", { threadId: thread.id, requestId: cards()[0].id, answers: { answer: PASSWORD } });
  expect((await asked).text).toMatch(new RegExp(`^It failed with exit code ${PASSWORD.length}\\. What it printed is not shown`));
  await client.release(thread.id);
  await client.until("the turn to end", () => client.status(thread.id) === "idle");
  expect(JSON.stringify(client.states)).not.toContain(PASSWORD);
  expect(holding(host.data)).toEqual([]);
  await helper.close();
});
