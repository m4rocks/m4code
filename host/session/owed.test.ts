import { describe, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { Owed } from "./owed.ts";
import type { SessionHost } from "./ports.ts";

describe("Owed.save", () => {
  it("writes only dirty indices instead of rewriting the tail on an earlier row update", () => {
    const saveEntries = vi.fn();
    const host = { db: { saveEntries } } as unknown as SessionHost;
    const entries: Entry[] = [
      { User: "first" },
      { Agent: "reply 1" },
      { User: "second" },
      { Agent: "reply 2" },
    ];
    const owed = new Owed(entries.length);
    owed.changed(0);
    expect(owed.save(host, "t1", entries)).toBe(true);
    expect(saveEntries).toHaveBeenCalledTimes(1);
    expect(saveEntries.mock.calls[0]![1]).toEqual([[0, { User: "first" }]]);
    expect(saveEntries.mock.calls[0]![2]).toBe(4);
  });

  it("handles truncation via unsavedFrom and drops entries past the new length", () => {
    const saveEntries = vi.fn();
    const host = { db: { saveEntries } } as unknown as SessionHost;
    const entries: Entry[] = [{ User: "kept" }];
    const owed = new Owed(3);
    owed.unsavedFrom(1);
    expect(owed.save(host, "t1", entries)).toBe(true);
    expect(saveEntries.mock.calls[0]![1]).toEqual([]);
    expect(saveEntries.mock.calls[0]![2]).toBe(1);
  });
});
