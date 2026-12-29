import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/react";
import type { ReactElement } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { ChatTimeline } from "@/chat/timeline/ChatTimeline";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { Home } from "@/home/Home";
import { connectedHostIds, registerConnection, unregisterConnection } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import { RpcError, type Connection } from "@/runtime/rpc";
import { useSelection } from "@/runtime/selection";
import {
  clearOfflineFiles,
  enqueueCreate,
  enqueueSend,
  listOutbox,
  readOfflineFiles,
  removeOutbox,
  stageOfflineEntries,
} from "@/runtime/sendOutbox";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";

import { Composer } from "./Composer";
import { readDraft } from "./composer.logic";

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
  vi.unstubAllGlobals();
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

it("keeps the Send button rather than Stop while an offline send is still queued", async () => {
  seedThread("offline");
  render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "ship it");
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  await waitFor(() => expect(usePendingSends.getState().byThread.t1?.[0]?.durable).toBe(true));
  // The send waits in the local outbox, not with the host: there is no turn to stop, so the box keeps Send.
  expect(screen.queryByLabelText("Stop the turn")).toBeNull();
  expect(screen.getByLabelText("Send message")).toBeTruthy();
});

/** The doc with only its last attachment chip kept, as removing the earlier chips would leave it. */
function keepLastChip(doc: JSONContent): JSONContent {
  const refs: JSONContent[] = [];
  const walk = (node: JSONContent): void => {
    if (node.type === "attachmentRef") refs.push(node);
    node.content?.forEach(walk);
  };
  walk(doc);
  const keep = refs[refs.length - 1];
  const prune = (node: JSONContent): JSONContent | null => {
    if (node.type === "attachmentRef") return node === keep ? node : null;
    if (!node.content) return node;
    return { ...node, content: node.content.map(prune).filter((child): child is JSONContent => child !== null) };
  };
  return prune(doc) ?? doc;
}

it("sends only the files whose offline chips remain in the document", async () => {
  seedThread("offline");
  const { container } = render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "look at these");
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: {
      files: [
        new File(["a"], "a.txt", { type: "text/plain" }),
        new File(["b"], "b.txt", { type: "text/plain" }),
      ],
    },
  });
  await waitFor(async () => expect(await readOfflineFiles("t1")).toHaveLength(2));

  // Remove the first chip, as the user would; only the second file may ride along.
  act(() => {
    editorOf(box).commands.setContent(keepLastChip(editorOf(box).getJSON()));
  });

  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  const [row] = await listOutbox("h1");
  expect(row!.files.map((file) => file.name)).toEqual(["b.txt"]);
  // The local chip id never goes out as an attachment id.
  expect(row!.params.attachments).toEqual([]);
});

it("sends staged files when Enter beats the IndexedDB load on mount", async () => {
  seedThread("offline");
  // A reload left a draft holding an offline chip, with its file staged under that chip's id.
  localStorage.setItem(
    "m4code.composer.draft.t1",
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "attachmentRef",
              attrs: { id: "offline:chip-1", name: "notes.txt", mime: "text/plain", preview: "", index: 1 },
            },
            { type: "text", text: " look" },
          ],
        },
      ],
    }),
  );
  await stageOfflineEntries("t1", [
    { id: "offline:chip-1", file: new File(["x"], "notes.txt", { type: "text/plain" }) },
  ]);

  render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  // Enter in the same tick as the mount: the load effect's IndexedDB read cannot have resolved yet.
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(1));
  const [row] = await listOutbox("h1");
  expect(row!.files.map((file) => file.name)).toEqual(["notes.txt"]);
});

it("re-stages a refused send's offline files so a resubmit still uploads them", async () => {
  seedThread("offline");
  let refuse = true;
  const request = vi.fn((method: string) => {
    if (method !== "message.send") return Promise.reject(new Error(`unexpected call ${method}`));
    return refuse
      ? Promise.reject(new RpcError("no such thread", "not_found"))
      : Promise.resolve({ queued: false });
  });
  registerConnection("h1", { request } as unknown as Connection, { url: "ws://unit.test/ws", token: null, primary: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: "att-1", name: "notes.txt", mime: "text/plain", bytes: 1 }),
    })),
  );
  const { container } = render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "look at this");
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
  });
  await waitFor(async () => expect(await readOfflineFiles("t1")).toHaveLength(1));

  fireEvent.keyDown(box, { key: "Enter" });

  // The host definitively refuses: the row leaves the outbox, the words come back, and the file is staged again.
  await waitFor(() => expect(editorOf(box).getText()).toContain("look at this"));
  await waitFor(async () => expect(await listOutbox("h1")).toHaveLength(0));
  await waitFor(async () => expect(await readOfflineFiles("t1")).toHaveLength(1));

  // Resubmitting uploads the file again and sends it as a real attachment id.
  refuse = false;
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "message.send",
      expect.objectContaining({ attachments: ["att-1"] }),
      { durable: true },
    ),
  );
});

it("puts another thread's refused row back in that thread's draft, not this box", async () => {
  // Two sessions on one host, with rows already queued for both.
  useAppStore.setState({
    threads: { t1: summary(), t2: summary({ id: "t2", title: "Other" }) },
    details: { t1: { entries: [], state: threadState() }, t2: { entries: [], state: threadState() } },
    projects: [project],
    harnesses: [harnessInfo],
    environments: { h1: { ...env("offline"), threads: { t1: summary(), t2: summary({ id: "t2" }) } } },
    threadHosts: { t1: "h1", t2: "h1" },
    primaryHostId: "h1",
  });
  const request = vi.fn((method: string, params: { threadId?: string }) => {
    if (method !== "message.send") return Promise.reject(new Error(`unexpected call ${method}`));
    return params.threadId === "t2"
      ? Promise.reject(new RpcError("no such thread", "not_found"))
      : Promise.resolve({ queued: false });
  });
  registerConnection("h1", { request } as unknown as Connection, { url: "ws://unit.test/ws", token: null, primary: true });
  // An older row for t1 (so this send drains the whole host) and a row for t2 the host will refuse.
  await enqueueSend({
    hostId: "h1",
    threadId: "t1",
    params: { threadId: "t1", text: "earlier", attachments: [], steer: false },
    doc: null,
  });
  await enqueueSend({
    hostId: "h1",
    threadId: "t2",
    params: { threadId: "t2", text: "other thread words", attachments: [], steer: false },
    doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "other thread words" }] }] },
  });

  render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "mine");
  fireEvent.keyDown(box, { key: "Enter" });

  await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "message.send")).toHaveLength(3));
  // t2's refused document went back to t2's own saved draft...
  await waitFor(() => expect(readDraft(window.localStorage, "t2")).toContain("other thread words"));
  // ...and never into the box on screen.
  expect(editorOf(box).getText()).not.toContain("other thread words");
});

it("moves a hydrated send past the entries the conversation held when the host accepted it", async () => {
  seedThread("offline");
  // The conversation already holds two entries, one with the same words as the queued send.
  useAppStore.setState((current) => ({
    details: { t1: { entries: [{ User: "go" }, { User: "earlier" }], state: current.details.t1!.state } },
  }));
  const queued = await enqueueSend({
    hostId: "h1",
    threadId: "t1",
    params: { threadId: "t1", text: "go", attachments: [], steer: false },
    doc: null,
  });
  // Boot hydrated the row into a durable bubble with after: 0, which must not settle against the older "go".
  usePendingSends.getState().hydrate(await listOutbox("h1"));
  expect(usePendingSends.getState().byThread.t1?.[0]).toEqual(expect.objectContaining({ after: 0, durable: true }));
  registerConnection(
    "h1",
    {
      request: vi.fn((method: string) =>
        method === "message.send" ? Promise.resolve({ queued: false }) : Promise.reject(new Error(`unexpected ${method}`)),
      ),
    } as unknown as Connection,
    { url: "ws://unit.test/ws", token: null, primary: true },
  );

  render_ui(<Composer threadId="t1" />);
  const box = screen.getByLabelText("Message the agent");
  type(box, "next");
  fireEvent.keyDown(box, { key: "Enter" });

  // The drain sends the hydrated row first; accepting it moves its settlement point past the entries held now.
  await waitFor(() =>
    expect(usePendingSends.getState().byThread.t1?.find((send) => send.commandId === queued.commandId)).toEqual(
      expect.objectContaining({ durable: false, after: 2 }),
    ),
  );
});

it("keeps this composer's picked choices when an older queued create lands first", async () => {
  seedHome("offline");
  const request = vi.fn((method: string, params: { prompt?: string }) => {
    if (method !== "threads.create") return Promise.reject(new Error(`unexpected call ${method}`));
    return params.prompt === "old idea"
      ? Promise.resolve(summary({ id: "t-old" }))
      : Promise.reject(new Error("Device disconnected."));
  });
  registerConnection("h1", { request } as unknown as Connection, { url: "ws://unit.test/ws", token: null, primary: true });
  // A create queued earlier, before this composer existed.
  await enqueueCreate({
    hostId: "h1",
    provisionalKey: "new:old",
    harness: "claude",
    agentName: "Claude Code",
    params: {
      cwd: "/work/one",
      harness: "claude",
      model: null,
      effort: null,
      permission: null,
      prompt: "old idea",
      attachments: [],
      parentId: null,
      side: false,
      worktree: false,
    },
    doc: null,
  });

  render_ui(<Home />);
  act(() => useNewSessionTarget.getState().pick({ model: "opus" }, "h1"));
  const box = screen.getByLabelText("First message");
  type(box, "new idea");
  fireEvent.keyDown(box, { key: "Enter" });

  // The older create lands first; this composer's own create stays queued on the unreachable host.
  await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "threads.create")).toHaveLength(2));
  await waitFor(() => expect(useAppStore.getState().threads["t-old"]).toBeDefined());
  // Landing the other row's create must not clear the choices picked here for the next session.
  expect(useNewSessionTarget.getState().picked.model).toBe("opus");
});
