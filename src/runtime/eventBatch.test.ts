import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { createEventBatcher } from "./eventBatch";

const entry = (threadId: string, index: number, text: string): Event => ({
  type: "entry",
  threadId,
  index,
  entry: { Agent: text },
});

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
