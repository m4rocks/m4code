import { describe, expect, it } from "vite-plus/test";

import { upgradeAvailable } from "./UpdatesSection";

describe("coding agent updates", () => {
  it.each([
    ["1.9.9", "1.10.0", true],
    ["2.0.0", "1.99.0", false],
    ["1.2.3", "1.2.3", false],
    ["1.2.3-beta", "1.2.4", false],
    [null, "1.0.0", false],
    ["1.0.0", null, false],
  ] as const)("compares %s with %s", (current, latest, expected) => {
    expect(upgradeAvailable({ current, latest, command: null })).toBe(expected);
  });
});
