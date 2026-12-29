import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { HARNESSES } from "../store/wire.ts";
import { closeTestHosts } from "../test-host.ts";
import { requestOf, side, started, WAIT } from "./test-side.ts";

afterEach(closeTestHosts);

test.each(HARNESSES)("%s exposes one live plan for native and MCP updates", async (harness) => {
  const { h, tool, refusal } = await side();
  const { thread, agent } = await started(h, { harness });
  const plan = () => h.host.live.state(thread.id).plan;
  const items = [{ text: "Read code", status: "in_progress" }, { text: "Test", status: "pending" }];
  expect(await tool(thread, "update_progress", { items })).toBe("Updated.");
  expect(plan()).toEqual(items);
  await tool(thread, "update_progress", { items });
  expect(plan()).toEqual(items);

  agent.update({ sessionUpdate: "plan", entries: [{ content: "Test", status: "completed" }] });
  await vi.waitFor(() => expect(plan()).toEqual([{ text: "Test", status: "completed" }]), WAIT);
  await tool(thread, "update_progress", { items: [] });
  expect(plan()).toEqual([]);

  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(h.host.live.state(thread.id).turnStartedAt).toBeNull(), WAIT);
  expect(await refusal(thread, "update_progress", { items })).toContain("No active turn");
  expect(plan()).toEqual([]);
});

test("bad replacements preserve progress and a caller cannot target a different session", async () => {
  const { h, tool, refusal } = await side();
  const { thread } = await started(h);
  const other = await started(h);
  const step = { text: "🔍".repeat(200), status: "completed" };
  await tool(thread, "update_progress", { id: other.thread.id, items: [step] });
  expect(h.host.live.state(other.thread.id).plan).toEqual([]);
  for (const items of [null, {}, [step, null], [step, { ...step, text: " " }], [{ ...step, status: "unknown" }],
    [{ ...step, text: step.text + "x" }], Array(51).fill(step)]) {
    expect(await refusal(thread, "update_progress", { items })).toBeTruthy();
    expect(h.host.live.state(thread.id).plan).toEqual([step]);
  }
});

test("an MCP call filed before this turn cannot replace its checklist", async () => {
  const { h, bridge, tool } = await side();
  const { thread } = await started(h);
  const items = [{ text: "Current task", status: "in_progress" }];
  await tool(thread, "update_progress", { items });
  const createdAt = h.host.live.state(thread.id).turnStartedAt! - 1;
  const late = { ...requestOf(thread, "update_progress", { items: [] }), createdAt };
  await Effect.runPromise(Effect.flip(bridge.handle(late)));
  expect(h.host.live.state(thread.id).plan).toEqual(items);
});
