import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { loadThread, releaseThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";

import { SubagentPane } from "./SubagentPane";

vi.mock("@/runtime/details", () => ({
  loadThread: vi.fn(),
  releaseThread: vi.fn(),
}));

afterEach(() => {
  cleanup();
  useSelection.setState({ threadId: null });
  vi.clearAllMocks();
});

it.each([null, "native-call"])("keeps the transcript live when the main chat leaves the thread (%s)", (toolCallId) => {
  useSelection.setState({ threadId: "source" });
  const pane = render(<SubagentPane threadId="source" toolCallId={toolCallId} />);
  expect(loadThread).not.toHaveBeenCalled();

  act(() => useSelection.setState({ threadId: "other" }));
  expect(loadThread).toHaveBeenCalledWith("source");
  pane.unmount();
  expect(releaseThread).toHaveBeenCalledWith("source");
});
