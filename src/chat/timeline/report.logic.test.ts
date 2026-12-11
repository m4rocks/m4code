import { describe, expect, it } from "vite-plus/test";

import {
  isHiddenPrompt,
  parseSubagentReport,
  reportLine,
  reportState,
  typedPart,
} from "./report.logic";

/**
 * The three user-entry formats the host writes for the model: a subagent report, a hidden notice, a hand-off.
 * The parsers must match `src-tauri/src/harness/thread.rs` exactly, or the chat shows the model's plumbing.
 */

const report = [
  "[m4code subagent report]",
  "id: child-1",
  "harness: codex",
  "title: Fix login",
  "state: completed",
  "note: Your subagent's turn ended. Continue your task with its report below; send_subagent_message reaches it again.",
  "",
  "Done. Two files changed.",
].join("\n");

describe("parseSubagentReport", () => {
  it("reads the header and keeps the body", () => {
    expect(parseSubagentReport(report)).toEqual({
      id: "child-1",
      harness: "codex",
      title: "Fix login",
      state: "completed",
      body: "Done. Two files changed.",
    });
  });

  it("leaves a normal message alone", () => {
    expect(parseSubagentReport("Fix the parser please")).toBeNull();
    expect(parseSubagentReport("[m4code subagent report]\nno body marker")).toBeNull();
    expect(parseSubagentReport("[m4code subagent report]\nid: x\n\nbody")).toBeNull();
  });
});

describe("reportState", () => {
  it("names each ending, loudly when it failed", () => {
    expect(reportState("completed")).toEqual({ label: "Completed", tone: "subtle" });
    expect(reportState("interrupted")).toEqual({ label: "Interrupted", tone: "ended" });
    expect(reportState("failed")).toEqual({ label: "Failed", tone: "failed" });
  });
});

describe("reportLine", () => {
  it("says what the child did and how it ended", () => {
    const parsed = parseSubagentReport(report);
    expect(parsed && reportLine(parsed)).toBe("Fix login reported · done");
    expect(
      reportLine({ id: "c", harness: "claude", title: "Audit", state: "failed", body: "" }),
    ).toBe("Audit reported · failed");
  });
});

describe("hidden prompts and hand-offs", () => {
  it("hides the prompts the model gets instead of the reader", () => {
    expect(isHiddenPrompt("[m4code notice]\nsomething")).toBe(true);
    expect(isHiddenPrompt("[m4code usage notice]\nlimit")).toBe(true);
    expect(isHiddenPrompt("hello")).toBe(false);
  });

  it("shows only what the user typed in a hand-off", () => {
    const text = `You are taking over work from a Claude Code session in this folder. Its conversation so far is below.
<conversation>
earlier steps
</conversation>

User's next message:
Please finish the tests`;
    expect(typedPart(text)).toBe("Please finish the tests");
  });

  it("draws nothing for a hand-off the agent started itself", () => {
    const text = "You are taking over work from a Codex session in this folder.\n<conversation>\nx\n</conversation>\n\nUser's next message:\n";
    expect(typedPart(text)).toBe("");
  });

  it("leaves a normal message to the bubble", () => {
    expect(typedPart("Fix the parser")).toBeNull();
    expect(typedPart("[m4code notice]\nx")).toBe("");
  });
});
