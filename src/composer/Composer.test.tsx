import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Attachment } from "@/protocol/Attachment";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";

import { Composer } from "./Composer";

const sendMessage = vi.fn();
const searchFiles = vi.fn();
const createThread = vi.fn();
const uploadAttachment = vi.fn();

vi.mock("@/runtime/api", () => ({
  api: {
    sendMessage: (...args: unknown[]) => sendMessage(...args),
    searchFiles: (...args: unknown[]) => searchFiles(...args),
    createThread: (...args: unknown[]) => createThread(...args),
    uploadAttachment: (...args: unknown[]) => uploadAttachment(...args),
    setThreadOption: () => Promise.resolve(null),
    setThreadPermission: () => Promise.resolve(null),
    setThreadHarness: () => Promise.resolve(null),
    branches: () => Promise.resolve({ current: "main", local: ["main"] }),
  },
}));

/** The branch chip reads the folder's branches through React Query, so every composer needs a client. */
function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderPlain(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

vi.mock("./upload", () => ({ uploadAttachment: () => Promise.resolve({ id: "a1", name: "x", mime: "", bytes: 1 }) }));

function summary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/one",
    title: "A session",
    harness: "claude",
    model: "opus",
    effort: null,
    permission: "auto",
    status: "idle",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: { used: 42_000, size: 200_000 },
    ...overrides,
  };
}

function state(): ThreadState {
  return {
    plan: [],
    commands: [{ name: "compact", description: "Summarise the conversation" }],
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "opus",
        choices: [
          ["opus", "Opus"],
          ["sonnet", "Sonnet"],
        ],
      },
    ],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    configErrors: [],
  };
}

function seed(overrides: Partial<ThreadSummary> = {}) {
  const thread = summary(overrides);
  useAppStore.setState({
    threads: { t1: thread },
    details: { t1: { entries: [], state: state() } },
    projects: [
      { id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 },
    ],
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        enabled: true,
        problem: null,
        models: [{ id: "opus", name: "Opus" }],
        efforts: ["low", "high"],
        permissions: ["read-only", "auto", "full-access"],
        capabilities: [],
      },
    ],
  });
}

beforeEach(() => {
  sendMessage.mockReset().mockResolvedValue({ queued: false });
  searchFiles.mockReset().mockResolvedValue([]);
  createThread.mockReset();
  uploadAttachment.mockReset();
  useAppStore.setState({ threads: {}, details: {}, projects: [], harnesses: [] });
});

/** Mounted the way a pane mounts it, with no provider of its own above it. */
function renderComposer() {
  return render(<Composer threadId="t1" />);
}

afterEach(cleanup);

describe("Composer", () => {
  it("sends on Enter and empties the box", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    fireEvent.change(box, { target: { value: "ship it" } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage).toHaveBeenCalledWith({
      threadId: "t1",
      text: "ship it",
      attachments: [],
      steer: false,
    });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
  });

  it("queues on Enter and steers on Mod+Enter while the session works", async () => {
    seed({ status: "working" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    fireEvent.change(box, { target: { value: "one more thing" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ steer: false });

    fireEvent.change(box, { target: { value: "actually" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ text: "actually", steer: true });
  });

  it("sends once when Enter is pressed twice", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    fireEvent.change(box, { target: { value: "ship it" } });

    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  });

  it("starts one session when Enter is pressed twice on home", async () => {
    seed();
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    fireEvent.change(box, { target: { value: "build it" } });

    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
  });

  it("waits for an upload before sending", async () => {
    seed();
    let finish: ((attachment: Attachment) => void) | null = null;
    uploadAttachment.mockImplementation(
      () => new Promise<Attachment>((resolve) => (finish = resolve)),
    );
    const { container } = render(<Composer threadId="t1" />);
    const box = screen.getByLabelText("Message the agent");
    fireEvent.change(box, { target: { value: "look at this" } });

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
    });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/before sending/)).toBeTruthy();

    // Enter during the upload would send the message without the file it is waiting for.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      finish?.({ id: "a1", name: "notes.txt", mime: "text/plain", bytes: 1 });
    });
    await waitFor(() => expect(screen.queryByText(/Uploading/)).toBeNull());

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ attachments: ["a1"] });
  });

  it("treats a pending approval as a busy session", async () => {
    seed({ status: "needsYou" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    expect(screen.getByLabelText("Queue message")).toBeTruthy();
    fireEvent.change(box, { target: { value: "go ahead" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ steer: false });

    fireEvent.change(box, { target: { value: "actually, wait" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ steer: true });
  });

  it("searches the chosen project for @ mentions on home", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    fireEvent.change(box, { target: { value: "read @src" } });

    expect(await screen.findByRole("option", { name: /main\.ts/ })).toBeTruthy();
    expect(searchFiles).toHaveBeenCalledWith("/work/one", "src", 20);
  });

  it("keeps the line break on Shift+Enter without sending", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    fireEvent.change(box, { target: { value: "line" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("opens the slash menu and inserts the picked command", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/comp" } });

    const option = await screen.findByRole("option", { name: /\/compact/ });
    expect(option).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("/compact "));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("searches project files for an @ mention", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    fireEvent.change(box, { target: { value: "read @src" } });

    const option = await screen.findByRole("option", { name: /main\.ts/ });
    expect(option).toBeTruthy();
    expect(searchFiles).toHaveBeenCalledWith("/work/one", "src", 20);
  });
});
