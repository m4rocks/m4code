import { describe, expect, it } from "vitest";

import { kindLabel, stateLabel, updatedLabel } from "./github.logic";

const now = Date.UTC(2024, 5, 1, 12, 0, 0);

describe("updatedLabel", () => {
  it("calls the last minute just now", () => {
    expect(updatedLabel(now, now)).toBe("just now");
    expect(updatedLabel(now - 30_000, now)).toBe("just now");
  });

  it("counts minutes, hours and days", () => {
    expect(updatedLabel(now - 5 * 60_000, now)).toBe("5m ago");
    expect(updatedLabel(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(updatedLabel(now - 2 * 86_400_000, now)).toBe("2d ago");
  });

  it("dates anything older than a month", () => {
    const older = now - 90 * 86_400_000;
    expect(updatedLabel(older, now)).not.toContain("ago");
    expect(updatedLabel(older, now).length).toBeGreaterThan(0);
  });

  it("handles a clock that is ahead of the host", () => {
    expect(updatedLabel(now + 5_000, now)).toBe("just now");
  });
});

describe("labels", () => {
  it("names the tabs and the filter", () => {
    expect(kindLabel("issues")).toBe("Issues");
    expect(kindLabel("pulls")).toBe("Pull requests");
    expect(stateLabel("open")).toBe("Open");
    expect(stateLabel("closed")).toBe("Closed");
  });
});
