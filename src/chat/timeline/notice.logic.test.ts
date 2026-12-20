import { describe, expect, it } from "vite-plus/test";

import { classifyNotice } from "./notice.logic";

describe("classifyNotice", () => {
  it("classifies usage pacing notices with the warning limit tone", () => {
    expect(
      classifyNotice({
        text: "Usage pacing is ahead (+18 pts on 5-hour, 42% used) — told the agent.",
        error: false,
        event: null,
      }),
    ).toEqual({
      kind: "limit",
      tone: "limit",
      eyebrow: "Usage limit",
      active: false,
    });
  });

  it("classifies advisor nudges as subtle info notices", () => {
    expect(
      classifyNotice({
        text: "Nudged the agent to consult the advisor (3 recent tool failures).",
        error: false,
        event: null,
      }),
    ).toEqual({
      kind: "info",
      tone: "info",
      eyebrow: null,
      active: false,
    });
  });
});
