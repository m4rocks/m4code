import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import type { ReactElement } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { ChatTimeline } from "@/chat/timeline/ChatTimeline";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { Home } from "@/home/Home";
import { connectedHostIds, registerConnection, unregisterConnection } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import type { Connection } from "@/runtime/rpc";
import { useSelection } from "@/runtime/selection";
import { clearOfflineFiles, listOutbox, readOfflineFiles, removeOutbox } from "@/runtime/sendOutbox";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";

import { Composer } from "./Composer";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(async () => {
  cleanup();
  for (const row of await listOutbox()) await removeOutbox(row.commandId);
  for (const key of ["t1", "new-session"]) await clearOfflineFiles(key);
  for (const id of connectedHostIds()) unregisterConnection(id);
  usePendingSends.setState({ byThread: {}, starting: null });
  useSelection.setState({ threadId: null });
  useNewSessionTarget.setState({ hostId: null, projectId: null, explicitHost: false, explicitProject: false, attachmentHostId: null, picked: {} });
  useAppStore.setState({ details: {}, threads: {}, environments: {}, threadHosts: {}, remoteHosts: {}, primaryHostId: null, projects: [], harnesses: [] });
  localStorage.clear();
  vi.restoreAllMocks();
});

function render_ui(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const project = { id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 };

const harnessInfo = {
  harness: "claude" as const,
  name: "Claude Code",
  enabled: true,
  problem: null,
  models: [{ id: "opus", name: "Opus", efforts: [] }],
  efforts: [],
  permissions: ["auto" as const],
  capabilities: [],
  steering: "active" as const,
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: true,
  commands: [],
};

function env(status: "open" | "offline" | "reconnecting") {
  return {
    id: "h1",
    name: "Studio",
    url: "",
    address: null,
    isLocal: true,
    status,
    welcome: null,
    projects: [project],
    threads: {},
    harnesses: [harnessInfo],
    usage: [],
    settings: null,
    peers: [],
  };
}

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
    status: "stopped",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    native: false,
    ...overrides,
  };
}

function threadState(): ThreadState {
  return {
    plan: [],
    commands: [],
    config: [],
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
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
  };
}

/** A thread t1 on host h1 in the given connection status, with no server connection behind it. */
function seedThread(status: "open" | "offline" | "reconnecting"): void {
  useAppStore.setState({
    threads: { t1: summary() },
    details: { t1: { entries: [], state: threadState() } },
    projects: [project],
    harnesses: [harnessInfo],
    environments: { h1: { ...env(status), threads: { t1: summary() } } },
    threadHosts: { t1: "h1" },
    primaryHostId: "h1",
  });
}

/** Home's target: host h1 with a project and an agent, in the given connection status. */
function seedHome(status: "open" | "offline" | "reconnecting"): void {
  useAppStore.setState({
    projects: [project],
    harnesses: [harnessInfo],
    environments: { h1: env(status) },
    primaryHostId: "h1",
  });
}

/** The TipTap editor behind the box: TipTap keeps it on the element it edits. */
function editorOf(box: HTMLElement): Editor {
  return (box as HTMLElement & { editor: Editor }).editor;
}

function type(box: HTMLElement, text: string): void {
  act(() => {
    editorOf(box).chain().clearContent().insertContent(text).run();
  });
}

/** Registers a fake server connection for a host, so calls to it resolve instead of failing. */
function connectHost(hostId: string, answer: (method: string) => unknown) {
  const request = vi.fn((method: string) => Promise.resolve(answer(method)));
  registerConnection(hostId, { request } as unknown as Connection, { url: "ws://unit.test/ws", token: null, primary: true });
  return request;
}

it("initializes the attachment count from a restored draft's chips", async () => {
  seedHome("open");
  // A draft holding one attachment chip and no words, as a reload left it.
  localStorage.setItem(
    "m4code.composer.draft.new",
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "attachmentRef", attrs: { id: "a1", name: "shot.png", mime: "image/png", preview: "", index: 1 } },
            { type: "text", text: " " },
          ],
        },
      ],
    }),
  );
  render_ui(<Composer threadId={null} />);

  // The chip is back in the box, and the count it starts with pins the new session to the chip's host.
  await screen.findByText("Image 1");
  expect(JSON.stringify(editorOf(screen.getByLabelText("First message")).getJSON())).toContain("attachmentRef");
  await waitFor(() => expect(useNewSessionTarget.getState().attachmentHostId).toBe("h1"));
});

it("persists an offline send to the outbox before clearing the draft", async () => {
  seedThread("offline");
  render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "ship it");
  fireEvent.keyDown(box, { key: "Enter" });

  // The row is durably in the outbox, and only then is the draft gone.
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  const [row] = await listOutbox("h1");
  expect(row).toMatchObject({
    method: "message.send",
    hostId: "h1",
    threadId: "t1",
    params: { threadId: "t1", text: "ship it", attachments: [], steer: false },
  });
  await waitFor(() => expect(editorOf(box).isEmpty).toBe(true));
  expect(localStorage.getItem("m4code.composer.draft.t1")).toBeNull();

  // The bubble shows the queued state: durable, and failed once the unreachable host refused the try.
  await waitFor(() => expect(usePendingSends.getState().byThread.t1?.[0]?.failed).toBeTruthy());
  expect(usePendingSends.getState().byThread.t1?.[0]).toEqual(
    expect.objectContaining({ commandId: row!.commandId, hostId: "h1", durable: true, text: "ship it" }),
  );
  expect(await listOutbox("h1")).toHaveLength(1);
});

it("stages offline attachments in IndexedDB and rides them into the queued send", async () => {
  seedThread("offline");
  const { container } = render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "look at this");

  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
  });
  await waitFor(async () => expect(await readOfflineFiles("t1")).toHaveLength(1));
  // The chip carries a local id, not a host attachment id.
  const chips = JSON.stringify(editorOf(box).getJSON());
  expect(chips).toContain("offline:");
  expect(chips).toContain("notes.txt");

  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  const [row] = await listOutbox("h1");
  expect(row!.files.map((file) => file.name)).toEqual(["notes.txt"]);
  // The local chip id never goes out as an attachment id; the outbox uploads the file at send time.
  expect(row!.params.attachments).toEqual([]);
  // Staged files clear once the row holding them is persisted.
  await waitFor(async () => expect(await readOfflineFiles("t1")).toHaveLength(0));
});

it("shows Retry and Cancel on a queued bubble: Cancel restores the draft, Retry sends when the host returns", async () => {
  seedThread("offline");
  render_ui(
    <div style={{ display: "flex", flexDirection: "column", height: 600 }}>
      <ChatTimeline threadId="t1" />
      <Composer threadId="t1" />
    </div>,
  );
  const box = screen.getByLabelText("Message the agent");

  type(box, "ship it");
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));

  // The bubble carries the queued line, not a generic working spinner.
  await screen.findByText("Queued — sends when Studio reconnects");
  expect(document.querySelector('[data-turn="starting"]')).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(0));
  await waitFor(() => expect(usePendingSends.getState().byThread.t1).toBeUndefined());
  // The writer's words are back in the box.
  await waitFor(() => expect(editorOf(box).getText()).toBe("ship it"));

  // Send again, then bring the host back and retry from the bubble.
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  await screen.findByText("Queued — sends when Studio reconnects");
  const request = connectHost("h1", () => ({ queued: false }));

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(0));
  expect(request).toHaveBeenCalledWith("message.send", expect.objectContaining({ text: "ship it" }), { durable: true });
  await waitFor(() => expect(usePendingSends.getState().byThread.t1?.[0]?.durable).toBe(false));
});

it("Home offline shows the waiting notice and enqueues the create", async () => {
  seedHome("offline");
  render_ui(
    <div style={{ display: "flex", flexDirection: "column", height: 700 }}>
      <Home />
    </div>,
  );
  const box = screen.getByLabelText("First message");
  type(box, "build it");
  fireEvent.keyDown(box, { key: "Enter" });

  // The create is persisted before the draft clears, and the starting view says what it waits for.
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  const [row] = await listOutbox("h1");
  expect(row).toMatchObject({ method: "threads.create", hostId: "h1", params: expect.objectContaining({ prompt: "build it" }) });
  await screen.findByText("Waiting for Studio to reconnect…");
  expect(document.querySelector('[data-turn="starting"]')).toBeNull();
  expect(usePendingSends.getState().starting).toEqual(
    expect.objectContaining({ commandId: row!.commandId, hostId: "h1", durable: true }),
  );
  await waitFor(() => expect(editorOf(box).isEmpty).toBe(true));

  // Cancelling drops the queued create and puts the first message back in the box.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(0));
  await waitFor(() => expect(usePendingSends.getState().starting).toBeNull());
  await waitFor(() => expect(editorOf(box).getText()).toBe("build it"));
});
