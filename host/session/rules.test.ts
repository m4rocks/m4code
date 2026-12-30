import { describe, expect, it } from "vite-plus/test";

import type { ElicitationField } from "@/protocol/ElicitationField";
import type { Entry } from "@/protocol/Entry";

import { adapterStarted, newCall } from "../harness/thread/entry.ts";
import { answerMessage, automaticOutcome, currentStepOf, decideSteer, formContent, isNativeWorktreeTool, isNewWork, mergeMeta, promptText } from "./rules.ts";

const field = (name: string, rest: Partial<ElicitationField> = {}): ElicitationField => ({ title: name, field: name, kind: "Text", options: [], note: null, ...rest });
const option = (value: string) => ({ value, label: value, description: null });

it("steers by what the adapter says, never by its name", () => {
  const plan = (steering: "active" | "followUp" | "queueOnly", steeringAcceptsAttachments: boolean, files: boolean) => decideSteer({ steering, steeringAcceptsAttachments }, files);
  expect([plan("queueOnly", true, false), plan("followUp", true, true), plan("active", false, false), plan("active", false, true), plan("active", true, true)]).toEqual(["refuse", "followUp", "active", "interruptRestart", "active"]);
});

it("reads a prompt's text without its files", () => {
  expect(promptText([{ type: "text", text: "a" }, { type: "image", text: "no" }, { type: "text", text: "b" }])).toBe("ab");
});

it("knows the agent's own worktree tools by their whole name", () => {
  expect(["EnterWorktree", " ExitWorktree x", "EnterWorktrees", "Bash EnterWorktree"].map(isNativeWorktreeTool)).toEqual([true, true, false, false]);
});

it("tells new work from a note set into the transcript", () => {
  const says = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { text } });
  expect([says("On it"), says("\n\n> Task stopped"), { sessionUpdate: "tool_call" }, { sessionUpdate: "tool_call_update" }].map(isNewWork)).toEqual([true, false, true, false]);
});

it("puts two sets of session fields side by side", () => {
  const claude = { claudeCode: { options: { a: 1 } } };
  expect(mergeMeta(claude, { claudeCode: { options: { b: 2 } }, x: 1 })).toEqual({ claudeCode: { options: { a: 1, b: 2 } }, x: 1 });
  expect([mergeMeta(null, { a: 1 }), claude]).toEqual([{ a: 1 }, { claudeCode: { options: { a: 1 } } }]);
});

describe("answers", () => {
  const fields = [field("a"), field("b")];
  const shown = { kind: "question", id: "q", title: "Which one?\n\nPick", fields } as const;

  it("go out as a message that quotes the question", () => {
    expect(answerMessage({ ...shown, fields }, { a: ["x", "y"], b: "z" })).toBe("> Which one?\n>\n> Pick\n\nx, y; z");
    expect(answerMessage({ ...shown, fields }, { a: true })).toBe("> Which one?\n>\n> Pick\n\ntrue");
    expect(answerMessage({ ...shown, fields }, { a: "", b: [] })).toBeNull();
    expect(answerMessage({ ...shown, fields: [field("a", { kind: { Secret: { command: "ls", folder: "/", admin: false } } })] }, { a: "hunter2" })).toBeNull();
  });

  it("include the user's own words beside the options they chose", () => {
    const choice = field("c", { kind: "Choice", options: [option("a")], note: { field: "c_other", value: null } });
    const many = field("m", { kind: "MultiChoice", options: [option("a"), option("b")], note: { field: "m_other", value: null } });
    const fields = [choice, many];
    const ask = { kind: "question", id: "q", title: "Which?", fields } as const;
    expect(answerMessage(ask, { c: "a", c_other: " mine " })).toBe("> Which?\n\na, mine");
    expect(answerMessage(ask, { c_other: " typed " })).toBe("> Which?\n\ntyped");
    expect(answerMessage(ask, { m: ["a"], m_other: " mine " })).toBe("> Which?\n\na, mine");
    expect(answerMessage(ask, { m_other: " typed " })).toBe("> Which?\n\ntyped");
    expect(answerMessage(ask, { c_other: "   " })).toBeNull();
  });

  it("go into the form in the types it asked for", () => {
    const form = [field("yes", { kind: "Boolean" }), field("no", { kind: "Boolean" }), field("n", { kind: { Number: { whole: true } } }), field("t"), field("skipped")];
    expect(formContent(form, { yes: "true", no: false, n: "4", t: "x" })).toEqual({ yes: true, no: false, n: 4, t: "x" });
  });

  it("put the user's own words where the agent wants them", () => {
    const note = { field: "own", value: "None of the above" };
    const choice = [field("c", { kind: "Choice", options: [option("a")], note })];
    expect(formContent(choice, { c: "a" })).toEqual({ c: "a" });
    expect(formContent(choice, { c: "mine" })).toEqual({ own: "mine", c: "None of the above" });
    const many = [field("m", { kind: "MultiChoice", options: [option("a")], note })];
    expect(formContent(many, { m: ["a"], own: "mine" })).toEqual({ m: ["a", "None of the above"], own: "mine" });
    expect(formContent(many, { m: ["a"] })).toEqual({ m: ["a"] });
  });
});

describe("the current step", () => {
  const tool = (title: string, status: "Running" | "Done" = "Done", kind = "read"): Entry => ({ Tool: { ...newCall(title), title, status, kind } });
  const step = (...entries: Entry[]) => currentStepOf(entries, "C:\\repo\\", true);

  it("is the running tool, else the last one of this turn, else thinking or working", () => {
    expect(step({ User: "x" }, tool("a", "Running"), tool("b"))).toBe("a");
    expect(step(tool("old"), { User: "x" }, tool("a"), tool("b"), { Agent: "hm" })).toBe("b");
    expect(step(tool("a"), { Thought: "hm" })).toBe("Thinking…");
    expect(step(tool("old"), { User: "x" }, adapterStarted("Codex"))).toBe("Working…");
    expect(step(tool("", "Running", "edit"))).toBe("edit");
    expect(currentStepOf([tool("a", "Running")], "/r", false)).toBeNull();
  });

  it("names files without the session's folder", () => {
    expect(step(tool("Read file://C:/repo/a.ts and C:/repo/b.ts", "Running"))).toBe("Read a.ts and b.ts");
  });
});

it("answers a prompt once, and never saves a refusal in the agent's settings", () => {
  const options = ["reject_always", "allow_always", "allow_once"].map((kind) => ({ kind, optionId: kind }));
  expect(automaticOutcome(options, true)).toEqual({ outcome: "selected", optionId: "allow_once" });
  expect(automaticOutcome(options, false)).toEqual({ outcome: "cancelled" });
  const codex = [{ kind: "reject_once", optionId: "cancel" }, { kind: "reject_once", optionId: "decline" }];
  expect(automaticOutcome(codex, false)).toEqual({ outcome: "selected", optionId: "decline" });
  // Kind decides before order, and an option merely named `decline` of another kind is never the refusal.
  const refusing = [{ kind: "allow_always", optionId: "allow_always" }, { kind: "allow_once", optionId: "allow_once" }, { kind: "reject_always", optionId: "reject_always" }, { kind: "reject_once", optionId: "reject_once" }];
  expect(automaticOutcome(refusing, false)).toEqual({ outcome: "selected", optionId: "reject_once" });
  expect(automaticOutcome([{ kind: "allow_once", optionId: "decline" }, { kind: "reject_always", optionId: "decline" }], false)).toEqual({ outcome: "cancelled" });
  expect(automaticOutcome(null, true)).toEqual({ outcome: "cancelled" });
  // A refusal that lets the agent carry on beats the turn-ending `cancel`, in either order.
  const both = [
    { kind: "reject_once", optionId: "cancel" },
    { kind: "reject_once", optionId: "keep_waiting" },
  ];
  expect(automaticOutcome(both, false)).toEqual({ outcome: "selected", optionId: "keep_waiting" });
  expect(automaticOutcome([...both].reverse(), false)).toEqual({ outcome: "selected", optionId: "keep_waiting" });
  // `cancel` is the last resort when it is the only refusal offered.
  expect(automaticOutcome([{ kind: "allow_once", optionId: "allow_once" }, { kind: "reject_once", optionId: "cancel" }], false)).toEqual({
    outcome: "selected",
    optionId: "cancel",
  });
});
