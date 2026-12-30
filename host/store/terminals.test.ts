import { expect, test } from "vite-plus/test";

import { Db } from "./db.ts";
import type { SavedTerminal } from "./terminals.ts";

test("saved terminals round-trip, replace, and clear only when told", () => {
  const db = Db.open(":memory:");
  try {
    const row: SavedTerminal = {
      id: "t1",
      ownerKey: "direct:a",
      clientTerminalId: "c1",
      cwd: "/tmp",
      cols: 80,
      rows: 24,
      seq: 3,
      ring: [
        { seq: 2, data: "x" },
        { seq: 3, data: "y😀" },
      ],
      partialFront: true,
      createdAt: 1,
      lastActivityAt: 2,
      savedAt: 3,
    };
    db.saveSavedTerminals([row]);
    expect(db.readSavedTerminals()).toEqual([row]);
    // Reading does not consume: a start that failed after restoring loses nothing.
    expect(db.readSavedTerminals()).toEqual([row]);
    db.clearSavedTerminals();
    expect(db.readSavedTerminals()).toEqual([]);
    // A later stop replaces what an earlier one saved.
    db.saveSavedTerminals([row]);
    db.saveSavedTerminals([]);
    expect(db.readSavedTerminals()).toEqual([]);
  } finally {
    db.close();
  }
});

test("a failed replace rolls back, and a corrupt ring reads as empty without a partial front", () => {
  const db = Db.open(":memory:");
  try {
    const row: SavedTerminal = {
      id: "t1",
      ownerKey: "direct:a",
      clientTerminalId: null,
      cwd: "/tmp",
      cols: 80,
      rows: 24,
      seq: 1,
      ring: [],
      partialFront: false,
      createdAt: 1,
      lastActivityAt: 1,
      savedAt: 1,
    };
    db.saveSavedTerminals([row]);
    // A duplicate id violates the primary key: the whole replace rolls back, keeping the old row.
    expect(() => db.saveSavedTerminals([{ ...row, cwd: "/other" }, row])).toThrow();
    expect(db.readSavedTerminals()).toEqual([row]);
    // A corrupt ring decodes as empty, and an empty ring is never a partial front.
    db.prepare("UPDATE saved_terminals SET ring = 'corrupt', partial_front = 1").run();
    expect(db.readSavedTerminals()).toEqual([{ ...row, ring: [], partialFront: false }]);
  } finally {
    db.close();
  }
});
