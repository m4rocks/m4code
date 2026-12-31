import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";

const mocks = vi.hoisted(() => ({
  interruptThread: vi.fn(),
  sendQueued: vi.fn(),
  sendMessage: vi.fn(),
  entryAttachments: vi.fn(),
  downloadAttachment: vi.fn(),
  removeQueued: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({ api: mocks }));

import { useComposerDraft } from "@/composer/composerDraft";
import { usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";

import { dismissPendingQuestions, editQueuedInComposer, interruptThread, retryTurn, sendQueuedNow, useStopping } from "./actions";

const message: QueuedMessage = { id: "q1", text: "next", attachments: [], createdAt: 1 };

function open(turnStartedAt: number | null): void {
  const state = { queued: [message], turnStartedAt } as unknown as ThreadState;
  useAppStore.setState({ details: { t1: { entries: [{ User: "hello" }], state } } });
}

const queued = () => useAppStore.getState().details.t1?.state?.queued;
const pending = () => (usePendingSends.getState().byThread.t1 ?? []).map(({ text, origin, after }) => ({ text, origin, after }));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(null);
  mocks.entryAttachments.mockResolvedValue([]);
  usePendingSends.setState({ byThread: {} });
  useComposerDraft.setState({ pending: {}, handoff: {} });
  open(null);
});

describe("a queued message for another agent", () => {
  const handoff = { harness: "codex" as const, model: "gpt", effort: "high" };

  it("keeps its agent when it is edited", async () => {
    await editQueuedInComposer("t1", { ...message, handoff });
    expect(useComposerDraft.getState().handoff.t1).toEqual(handoff);
  });

  it("stays in the queue when sent now, until the session has moved", async () => {
    await sendQueuedNow("t1", { ...message, handoff });
    expect(mocks.sendQueued).toHaveBeenCalledWith("t1", "q1");
    expect(queued()).toEqual([message]);
    expect(pending()).toEqual([]);
  });
});

describe("interruptThread", () => {
  it("stops the turn through the api, which routes to the session's own host", async () => {
    await interruptThread("t1");
    expect(mocks.interruptThread).toHaveBeenCalledWith("t1");
  });

  it("says it is stopping until that turn ends, and not for the next one", async () => {
    open(100);
    const { result } = renderHook(() => useStopping("t1"));
    expect(result.current).toBe(false);
    await act(() => interruptThread("t1"));
    expect(result.current).toBe(true);
    act(() => open(null));
    expect(result.current).toBe(false);
    act(() => open(200));
    expect(result.current).toBe(false);
  });

  it("offers Stop again when the host could not be asked", async () => {
    open(300);
    mocks.interruptThread.mockRejectedValue(new Error("gone"));
    const { result } = renderHook(() => useStopping("t1"));
    await act(() => interruptThread("t1"));
    expect(result.current).toBe(false);
  });
});

it("brings a message's files back as chips alone, not as markers in its words too", async () => {
  mocks.downloadAttachment.mockResolvedValue({ attachment: { id: "a", name: "shot.pdf", mime: "application/pdf", bytes: 1 }, blob: new Blob() });
  await editQueuedInComposer("t1", { ...message, text: "look at [file: shot.pdf] in @src/a.ts, not [file: other.pdf]", attachments: ["a"] });
  const [words, files] = useComposerDraft.getState().take("t1");
  expect(words).toEqual({ kind: "text", text: "look at  in @src/a.ts, not [file: other.pdf]" });
  expect(files?.kind).toBe("files");
});

describe("sendQueuedNow", () => {
  it("moves the message into the conversation before the host answers", () => {
    mocks.sendQueued.mockReturnValue(new Promise(() => {}));
    void sendQueuedNow("t1", message);
    expect(queued()).toEqual([]);
    expect(pending()).toEqual([{ text: "next", origin: undefined, after: 1 }]);
  });

  it("shows it as a steer while a turn runs", () => {
    open(100);
    mocks.sendQueued.mockReturnValue(new Promise(() => {}));
    void sendQueuedNow("t1", message);
    expect(pending()).toEqual([{ text: "next", origin: { kind: "steer" }, after: 1 }]);
  });

  it("draws no empty bubble for a message that is only files", () => {
    void sendQueuedNow("t1", { ...message, text: "", attachments: ["a1"] });
    expect(pending()).toEqual([]);
  });

  it("puts it back in the queue when the host refuses", async () => {
    mocks.sendQueued.mockRejectedValue(new Error("no"));
    await sendQueuedNow("t1", message);
    expect(queued()).toEqual([message]);
    expect(pending()).toEqual([]);
  });
});

describe("retryTurn", () => {
  it("shows the retry before the host answers, and takes it back when it fails", async () => {
    let refuse = (_error: Error) => {};
    mocks.sendMessage.mockReturnValue(new Promise((_resolve, reject) => (refuse = reject)));
    const retried = retryTurn("t1", 0, "hello");
    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.origin?.kind).toBe("retry");
    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled());
    expect(pending()[0]!.text).toBe(mocks.sendMessage.mock.calls[0]![0].text);
    refuse(new Error("no"));
    await retried;
    expect(pending()).toEqual([]);
  });
});

describe("dismissPendingQuestions", () => {
  it("dismisses ordinary questions while leaving lasting ones open", () => {
    const ordinary = { kind: "question" as const, id: "q1", title: "Pick one", fields: [] };
    const lasting = { kind: "question" as const, id: "q2", title: "Secret?", fields: [], lasting: true };
    const state = { queued: [], turnStartedAt: null, pending: [ordinary, lasting] } as unknown as ThreadState;
    useAppStore.setState({ details: { t1: { entries: [{ User: "hello" }], state } } });

    const takeBack = dismissPendingQuestions("t1");
    expect(useAppStore.getState().details.t1?.state?.pending).toEqual([lasting]);
    takeBack();
    expect(useAppStore.getState().details.t1?.state?.pending).toEqual([ordinary, lasting]);
  });
});
