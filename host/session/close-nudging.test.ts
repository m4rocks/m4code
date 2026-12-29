import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { defaultSettings } from "../store/settings.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "./bench.ts";

type Made = ReturnType<typeof makeBench>;
const benches: Made[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
afterEach(async () => {
  for (const made of benches.splice(0)) await made.close();
});

function vibeBench(closeNudgeModels: string[]) {
  const settings = { ...defaultSettings(), close_nudge_models: closeNudgeModels };
  const adapter = testAdapter("vibe", {}, { liveSteering: () => "interruptRestart" });
  const made = makeBench(adapter, { settings: () => settings });
  benches.push(made);
  return made;
}

describe("Close-tier nudging", () => {
  it("restarts Vibe once on repeated failed edits, hides the nudge prompt, and caps restarts per request", async () => {
    const b = vibeBench(["vibe:mistral-5-0-flash"]);
    const id = b.add({ model: "mistral-5-0-flash" }).id;
    b.send(id, "fix the bug");
    await b.settle();
    const agent = b.agents[0]!;
    expect(agent.prompts).toHaveLength(1);

    // Two failed edits to the same file without reading it triggers one interruptRestart
    agent.update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit src/a.ts", kind: "edit", status: "failed", locations: [{ path: "src/a.ts", line: 10 }] });
    agent.update({ sessionUpdate: "tool_call", toolCallId: "e2", title: "Edit src/a.ts", kind: "edit", status: "failed", locations: [{ path: "src/a.ts", line: 12 }] });
    await b.settle();

    expect(agent.cancels).toBe(1);
    agent.prompts[0]!.answer({ stopReason: "cancelled" });
    await b.settle();

    expect(agent.prompts).toHaveLength(2);
    expect(agent.promptText(1)).toContain("[m4code notice]");
    expect(agent.promptText(1)).toContain("Re-read");

    // Second failed-edit streak in the same user request must NOT trigger a second restart
    agent.update({ sessionUpdate: "tool_call", toolCallId: "e3", title: "Edit src/b.ts", kind: "edit", status: "failed", locations: [{ path: "src/b.ts", line: 1 }] });
    agent.update({ sessionUpdate: "tool_call", toolCallId: "e4", title: "Edit src/b.ts", kind: "edit", status: "failed", locations: [{ path: "src/b.ts", line: 2 }] });
    await b.settle();
    expect(agent.cancels).toBe(1);

    agent.prompts[1]!.answer({ stopReason: "end_turn" });
    await b.settle();

    // Timeline shows a notice, never a fake User bubble with the hidden prompt
    const entries = b.entries(id);
    expect(entries.some((e) => "Notice" in e && e.Notice.text.includes("Restarted the turn"))).toBe(true);
    expect(entries.filter((e) => "User" in e)).toHaveLength(1);
  });

  it("sends one turn-end verification follow-up after unverified code edits, and skips Standard-tier models", async () => {
    const close = vibeBench(["vibe:mistral-5-0-flash"]);
    const id = close.add({ model: "mistral-5-0-flash" }).id;
    close.send(id, "update src/app.ts");
    await close.settle();
    const agent = close.agents[0]!;

    agent.update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit src/app.ts", kind: "edit", status: "completed", locations: [{ path: "src/app.ts", line: 5 }] });
    await close.settle();
    agent.prompts[0]!.answer({ stopReason: "end_turn" });
    await close.settle();

    // Close-tier model automatically gets one hidden follow-up asking it to verify
    expect(agent.prompts).toHaveLength(2);
    expect(agent.promptText(1)).toContain("Verify your changes before finishing");
    agent.prompts[1]!.answer({ stopReason: "end_turn" });
    await close.settle();

    expect(close.entries(id).some((e) => "Notice" in e && e.Notice.text.includes("verify its edits"))).toBe(true);
    expect(close.entries(id).filter((e) => "User" in e)).toHaveLength(1);

    // Standard-tier model (not in close_nudge_models) gets NO verification follow-up
    const standard = vibeBench([]);
    const stdId = standard.add({ model: "mistral-5-0-flash" }).id;
    standard.send(stdId, "update src/app.ts");
    await standard.settle();
    const stdAgent = standard.agents[0]!;

    stdAgent.update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit src/app.ts", kind: "edit", status: "completed", locations: [{ path: "src/app.ts", line: 5 }] });
    await standard.settle();
    stdAgent.prompts[0]!.answer({ stopReason: "end_turn" });
    await standard.settle();

    expect(stdAgent.prompts).toHaveLength(1);
    expect(standard.entries(stdId).some((e) => "Notice" in e && e.Notice.text.includes("verify its edits"))).toBe(false);
  });
});
