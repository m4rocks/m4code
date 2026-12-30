import { expect, test } from "vite-plus/test";

import { Host } from "./lib/host.ts";

test("update_progress publishes the live checklist to clients over the MCP bridge", async () => {
  const host = await Host.start();
  const client = await host.connect();
  const thread = await client.chat(host.work);
  await client.busy(thread.id);
  const helper = host.mcp(thread.id);
  const lookup = async () => (await helper.call("tools/call", { name: "list_devices", arguments: {} })).result.content;
  for (let i = 0; i < 4; i++) expect(await lookup()).toHaveLength(1);
  const items = [{ text: "Read code", status: "in_progress" }];
  const updated = await helper.tool("update_progress", { items });
  expect(updated.isError).toBe(false);
  expect(updated.text).toContain("Updated (0/1 completed)");
  expect(updated.text).toContain('Current: "Read code"');
  await client.until("the live checklist", () => client.states[thread.id]?.plan?.length === 1);
  expect(client.states[thread.id].plan).toEqual(items);
  expect((await helper.tool("update_progress", { items: "not a list" })).isError).toBe(true);
  expect(client.states[thread.id].plan).toEqual(items);
  await client.release(thread.id);
  await client.until("the turn to end", () => client.status(thread.id) === "idle");
  expect((await helper.tool("update_progress", { items: [] })).isError).toBe(true);
  await helper.close();
});
