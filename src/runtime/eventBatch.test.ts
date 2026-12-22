import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { appendTo, createEventBatcher } from "./eventBatch";

const entry = (threadId: string, index: number, text: string): Event => ({
  type: "entry",
  threadId,
  index,
  entry: { Agent: text },
});

const append = (index: number, at: number, text: string) => ({ type: "append" as const, threadId: "t", index, at, text });

function collect() {
  const seen: [string | undefined, Event][] = [];
  const batcher = createEventBatcher((hostId, event) => seen.push([hostId, event]));
  return { seen, batcher };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createEventBatcher", () => {
  it("holds events until the batch goes out, then applies them in order", () => {
    const { seen, batcher } = collect();
    batcher.push("h", entry("t", 0, "a"));
    batcher.push("h", entry("t", 1, "b"));
    expect(seen).toEqual([]);
    batcher.flush();
    expect(seen.map(([, e]) => (e.type === "entry" ? e.index : -1))).toEqual([0, 1]);
  });

  it("keeps only the latest text of an entry streamed within one batch", () => {
    const { seen, batcher } = collect();
    batcher.push("h", entry("t", 3, "He"));
    batcher.push("h", entry("u", 0, "other thread"));
    batcher.push("h", entry("t", 3, "Hello"));
    batcher.flush();
    expect(seen).toHaveLength(2);
    expect(seen[0]![1]).toEqual(entry("t", 3, "Hello"));
  });

  it("does not merge an entry across a truncate or a state change for its thread", () => {
    const { seen, batcher } = collect();
    batcher.push("h", entry("t", 2, "old"));
    batcher.push("h", { type: "truncate", threadId: "t", len: 2 });
    batcher.push("h", entry("t", 2, "new"));
    batcher.flush();
    expect(seen.map(([, e]) => e.type)).toEqual(["entry", "truncate", "entry"]);
  });

  it("keeps hosts apart", () => {
    const { seen, batcher } = collect();
    batcher.push("a", entry("t", 0, "from a"));
    batcher.push("b", entry("t", 0, "from b"));
    batcher.flush();
    expect(seen.map(([host]) => host)).toEqual(["a", "b"]);
  });

  it("drops only the rejected host's queued events", () => {
    const { seen, batcher } = collect();
    batcher.push("old", entry("t", 0, "incompatible"));
    batcher.push("healthy", entry("t", 0, "still streaming"));
    batcher.drop("old");
    batcher.push("healthy", entry("t", 0, "updated"));
    batcher.flush();
    expect(seen).toEqual([["healthy", entry("t", 0, "updated")]]);
  });

  it("goes out on its own within the wait when no frame comes", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    const { seen, batcher } = collect();
    batcher.push("h", entry("t", 0, "a"));
    vi.advanceTimersByTime(60);
    expect(seen).toHaveLength(1);
  });
});

describe("text added to a message still being written", () => {
  it("joins what is held, keeps what a newer fetch already had, and refuses what follows text that is not here", () => {
    expect(appendTo({ Agent: "one" }, append(0, 3, " two"))).toEqual({ Agent: "one two" });
    expect(appendTo({ Thought: "one" }, append(0, 3, " two"))).toEqual({ Thought: "one two" });
    expect(appendTo({ Agent: "one two three" }, append(0, 3, " two"))).toEqual({ Agent: "one two" });
    expect(appendTo({ Agent: "on" }, append(0, 3, " two"))).toBeNull();
    expect(appendTo({ User: "one" }, append(0, 3, " two"))).toBeNull();
    expect(appendTo(undefined, append(0, 0, "one"))).toBeNull();
  });

  it("goes out once a batch: into the entry it follows, or with the additions around it", () => {
    const { seen, batcher } = collect();
    batcher.push("h", entry("t", 0, "a"));
    batcher.push("h", append(0, 1, "b"));
    batcher.push("h", append(1, 4, "c"));
    batcher.push("h", append(1, 5, "d"));
    batcher.flush();
    expect(seen.map(([, event]) => event)).toEqual([entry("t", 0, "ab"), append(1, 4, "cd")]);
  });

  it("keeps an addition that does not follow the last one apart, so the gap is still seen", () => {
    const { seen, batcher } = collect();
    batcher.push("h", append(1, 4, "c"));
    batcher.push("h", append(1, 9, "z"));
    batcher.flush();
    expect(seen).toHaveLength(2);
  });
});
