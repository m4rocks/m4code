import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Checkpoint } from "@/protocol/Checkpoint";
import { useSelection } from "@/runtime/selection";

import { AgentMessageActions, UserMessageActions } from "./MessageActions";

/**
 * The per-message actions: fork keeps the message it was asked about (the host keeps entries up to and including
 * the index), and rewind asks first, saying that the conversation loses the messages either way.
 */

const host = vi.hoisted(() => ({
  rewindThread: vi.fn(() => Promise.resolve(null)),
  forkThread: vi.fn(() => Promise.resolve({ id: "t2" })),
  sendMessage: vi.fn(() => Promise.resolve({ queued: false })),
  setThreadOption: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      rewindThread: host.rewindThread,
      forkThread: host.forkThread,
      sendMessage: host.sendMessage,
      setThreadOption: host.setThreadOption,
    },
  };
});

const checkpoints: Checkpoint[] = [
  {
    ordinal: 0,
    gitRef: "refs/m4code/t1/0",
    entryIndex: 3,
    createdAt: 0,
    prompt: "Fix the parser",
  },
];

beforeEach(() => {
  host.rewindThread.mockClear();
  host.forkThread.mockClear();
  useSelection.setState({ threadId: "t1" });
});

afterEach(cleanup);

describe("AgentMessageActions", () => {
  it("forks from the message it sits under, not the one after it", async () => {
    render(
      <AgentMessageActions
        threadId="t1"
        entryIndex={3}
        text="The parser is fixed."
        prompt="Fix the parser"
        config={[]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Fork the session from here" }));

    await waitFor(() => expect(host.forkThread).toHaveBeenCalledWith("t1", 3));
  });
});

describe("UserMessageActions", () => {
  it("says what a rewind costs before doing it", async () => {
    render(
      <UserMessageActions
        threadId="t1"
        entryIndex={3}
        text="Fix the parser"
        checkpoints={checkpoints}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit and rewind to this message" }));

    expect(screen.getByText("Rewind to before this message?")).toBeTruthy();
    expect(
      screen.getByText("Rewind to before this turn: the messages after it are removed."),
    ).toBeTruthy();
    expect(host.rewindThread).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Rewind" }));
    await waitFor(() => expect(host.rewindThread).toHaveBeenCalledWith("t1", 0, true));
  });

  it("keeps the files when the checkbox is cleared", async () => {
    render(
      <UserMessageActions
        threadId="t1"
        entryIndex={3}
        text="Fix the parser"
        checkpoints={checkpoints}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit and rewind to this message" }));
    fireEvent.click(screen.getByLabelText("Also restore the files to how they were"));
    fireEvent.click(screen.getByRole("button", { name: "Rewind" }));

    await waitFor(() => expect(host.rewindThread).toHaveBeenCalledWith("t1", 0, false));
  });
});
