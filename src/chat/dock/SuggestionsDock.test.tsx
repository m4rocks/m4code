import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";

import { SuggestionsDock } from "./SuggestionsDock";

const sendMessage = vi.fn();

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      sendMessage: (...args: unknown[]) => sendMessage(...args),
    },
  };
});

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockResolvedValue({ queued: false });
  usePendingSends.setState({ byThread: {} });
  useAppStore.setState({ details: {} });
});

afterEach(cleanup);

describe("SuggestionsDock", () => {
  it("sends the clicked suggestion text and adds an optimistic pending send", async () => {
    render(
      <SuggestionsDock
        threadId="t1"
        suggestions={[
          { label: "Commit & push", text: "Commit and push these changes." },
          { label: "Explain failures", text: "Explain the failed checks." },
        ]}
      />,
    );

    const btn = screen.getByRole("button", { name: "Commit & push" });
    expect(btn.getAttribute("title")).toBe("Commit and push these changes.");

    fireEvent.click(btn);
    expect(usePendingSends.getState().byThread.t1).toHaveLength(1);
    expect(usePendingSends.getState().byThread.t1?.[0]?.text).toBe("Commit and push these changes.");

    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith({
        threadId: "t1",
        text: "Commit and push these changes.",
        attachments: [],
        steer: false,
      });
    });
  });

  it("removes the optimistic pending send and re-enables buttons if sending fails", async () => {
    sendMessage.mockRejectedValueOnce(new Error("Host offline"));
    render(
      <SuggestionsDock
        threadId="t1"
        suggestions={[{ label: "Retry", text: "Retry the build." }]}
      />,
    );

    const btn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(usePendingSends.getState().byThread.t1).toBeUndefined();
      expect(btn).toHaveProperty("disabled", false);
    });
  });
});
