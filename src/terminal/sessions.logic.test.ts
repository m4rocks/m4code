import { beforeEach, describe, expect, it } from "vitest";

import {
  MAX_PENDING,
  exitNotice,
  forgetTerminal,
  pendingOutput,
  receiveExit,
  receiveOutput,
  registerSink,
  type TerminalSink,
} from "./sessions.logic";

function recorder(): TerminalSink & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    write: (data) => {
      written.push(data);
    },
  };
}

describe("terminal output routing", () => {
  const ids = ["t1", "t2", "t3"];

  beforeEach(() => {
    for (const id of ids) forgetTerminal(id);
  });

  it("writes straight to an attached instance", () => {
    const sink = recorder();
    registerSink("t1", sink);
    receiveOutput("t1", "hello");
    expect(sink.written).toEqual(["hello"]);
  });

  it("keeps output that arrives before an instance attaches, in order", () => {
    receiveOutput("t2", "first ");
    receiveOutput("t2", "second");
    const sink = recorder();
    registerSink("t2", sink);
    expect(sink.written).toEqual(["first second"]);
    expect(pendingOutput("t2")).toBeNull();
  });

  it("stops buffering once an instance is attached", () => {
    const sink = recorder();
    const detach = registerSink("t3", sink);
    detach();
    receiveOutput("t3", "after detach");
    const again = recorder();
    registerSink("t3", again);
    expect(again.written).toEqual(["after detach"]);
  });

  it("does not let an old instance's detach unhook a new one", () => {
    const first = recorder();
    const detachFirst = registerSink("t1", first);
    const second = recorder();
    registerSink("t1", second);
    detachFirst();
    receiveOutput("t1", "still here");
    expect(second.written).toEqual(["still here"]);
  });

  it("keeps only the tail of a long buffer", () => {
    receiveOutput("t2", "a".repeat(MAX_PENDING));
    receiveOutput("t2", "tail");
    const kept = pendingOutput("t2") ?? "";
    expect(kept.length).toBe(MAX_PENDING);
    expect(kept.endsWith("tail")).toBe(true);
  });

  it("prints the exit and forgets the buffer", () => {
    receiveOutput("t1", "stale");
    const sink = recorder();
    registerSink("t1", sink);
    receiveOutput("t1", "kept");
    receiveExit("t1", 2);
    expect(sink.written).toEqual(["stale", "kept", "\r\n[the shell exited with code 2]\r\n"]);
    expect(pendingOutput("t1")).toBeNull();
  });

  it("says so when the shell ended without a code", () => {
    expect(exitNotice(null)).toBe("\r\n[the shell ended]\r\n");
    expect(exitNotice(0)).toBe("\r\n[the shell exited with code 0]\r\n");
  });
});
