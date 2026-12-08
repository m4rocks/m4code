import { describe, expect, it } from "vitest";

import { draftProblem, everyMins, fromLocalInput, repeatLabel, toLocalInput } from "./schedule.logic";

describe("schedule logic", () => {
  it("maps repeats to the minutes the host stores", () => {
    expect(everyMins("once")).toBeNull();
    expect(everyMins("hourly")).toBe(60);
    expect(everyMins("daily")).toBe(1440);
    expect(everyMins("weekly")).toBe(10080);
  });

  it("names a stored repeat, and falls back to minutes for one this page cannot set", () => {
    expect(repeatLabel({ everyMins: null })).toBe("Once");
    expect(repeatLabel({ everyMins: 1440 })).toBe("Every day");
    expect(repeatLabel({ everyMins: 90 })).toBe("Every 90 minutes");
  });

  it("round-trips local input times", () => {
    const at = new Date(2027, 0, 5, 9, 30).getTime();
    expect(toLocalInput(at)).toBe("2027-01-05T09:30");
    expect(fromLocalInput("2027-01-05T09:30")).toBe(at);
    expect(fromLocalInput("")).toBeNull();
    expect(fromLocalInput("not a time")).toBeNull();
  });

  it("says what is missing before a schedule can be saved", () => {
    const now = 1_000;
    const ok = { cwd: "/w", prompt: "check CI", nextAt: 2_000 };
    expect(draftProblem(ok, now)).toBeNull();
    expect(draftProblem({ ...ok, cwd: "" }, now)).toBe("Pick a project.");
    expect(draftProblem({ ...ok, prompt: "  " }, now)).toBe("Write the prompt to send.");
    expect(draftProblem({ ...ok, nextAt: null }, now)).toBe("Pick when it first runs.");
    expect(draftProblem({ ...ok, nextAt: 500 }, now)).toBe("Pick a time in the future.");
  });
});
