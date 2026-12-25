import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { useShellLayout } from "@/shell/layout";

import { classifyNotice, noticeStep } from "./notice.logic";
import { NoticeRow } from "./TimelineRows";

afterEach(cleanup);

const review = (text: string, active = false, threadId: string | null = "child") => ({
  kind: "notice" as const,
  key: "notice-1",
  index: 1,
  text,
  error: false,
  event: { kind: "Review" as const, active },
  threadId,
  timestamp: null,
});

describe("a completion review's notice", () => {
  it("stays its own line, whatever the reviewer's words speak of", () => {
    const row = review("Completion review (Codex): changes requested.\n\nThe usage limit reached path returns an error.");
    expect(classifyNotice(row)).toEqual({ kind: "review", active: false });
    expect(noticeStep(row)).toBeNull();
  });

  it("opens the reviewer while it runs", () => {
    render(<NoticeRow row={review("Reviewing the changes (Codex)...", true)} />);
    expect(screen.getByRole("note").textContent).toContain("Reviewing the changes (Codex)...");
    fireEvent.click(screen.getByRole("button", { name: "Open reviewer" }));
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "child", toolCallId: null });
  });

  it("shows what was asked, and that it was not checked again", () => {
    render(<NoticeRow row={review("Completion review (Codex): changes requested, 1 fix. Sent to the agent; its fixes are not reviewed again.\n\n- Guard the empty list")} />);
    expect(screen.getByRole("note").textContent).toContain("its fixes are not reviewed again");
    expect(screen.getByRole("listitem").textContent).toBe("Guard the empty list");
  });

  it("has nobody to open when none started", () => {
    render(<NoticeRow row={review("Completion review skipped: no model.", false, null)} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
