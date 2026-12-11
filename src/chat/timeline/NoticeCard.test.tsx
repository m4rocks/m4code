import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { useSelection } from "@/runtime/selection";
import { useShellLayout } from "@/shell/layout";

import { NoticeRow, SubagentReportRow } from "./TimelineRows";

beforeEach(() => {
  useShellLayout.setState({ split: null });
  useSelection.setState({ threadId: "parent-1" });
});

afterEach(cleanup);

describe("NoticeRow", () => {
  it("renders single-line outlined notices with distinct tones and descriptions", () => {
    const { rerender } = render(
      <NoticeRow
        row={{
          kind: "notice",
          key: "n1",
          index: 1,
          text: "Handed off from Claude Code to Antigravity.",
          error: false,
          event: { kind: "Handoff", active: false },
        }}
      />,
    );
    expect(screen.getByRole("note").getAttribute("data-notice-tone")).toBe("handoff");
    expect(screen.getByText("Handed off from Claude Code to Antigravity.")).toBeTruthy();

    rerender(
      <NoticeRow
        row={{
          kind: "notice",
          key: "n2",
          index: 2,
          text: "Compacted.",
          error: false,
          event: { kind: "Compaction", active: false },
        }}
      />,
    );
    expect(screen.getByRole("note").getAttribute("data-notice-tone")).toBe("compaction");
    expect(screen.getByText("Compacted.")).toBeTruthy();

    rerender(
      <NoticeRow
        row={{
          kind: "notice",
          key: "n3",
          index: 3,
          text: "Agent process exited unexpectedly.",
          error: true,
          event: null,
        }}
      />,
    );
    expect(screen.getByRole("note").getAttribute("data-notice-tone")).toBe("error");
    expect(screen.getByText("Agent process exited unexpectedly.")).toBeTruthy();
  });
});

describe("SubagentReportRow", () => {
  it("draws a harness-badged visual card that opens the subagent split pane without switching main selection", () => {
    const onToggle = () => {};
    render(
      <SubagentReportRow
        row={{
          kind: "report",
          key: "report-5",
          index: 5,
          report: {
            id: "sub-99",
            harness: "antigravity",
            title: "Audit split pane layout",
            state: "completed",
            body: "Checked every caller.",
          },
        }}
        open={false}
        onToggle={onToggle}
      />,
    );

    expect(screen.getByRole("note").getAttribute("data-notice-tone")).toBe("antigravity");
    expect(screen.getByLabelText("Antigravity")).toBeTruthy();
    expect(screen.getByText("Audit split pane layout")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Inspect Audit split pane layout in subagent pane"));
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "sub-99" });
    expect(useSelection.getState().threadId).toBe("parent-1");
  });
});
