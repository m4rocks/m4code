import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import type { Editor } from "@tiptap/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useResolvedRequests } from "@/chat/dock/resolvedRequests";
import type { Attachment } from "@/protocol/Attachment";
import type { Harness } from "@/protocol/Harness";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useComposerDraft } from "@/composer/composerDraft";
import { Home } from "@/home/Home";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { usePendingSends } from "@/runtime/pendingSends";
import { useNewSessionTarget, startNewSession } from "@/sessions/newSession";
import { installKeybindings } from "@/shell/commands/keybindings";
import { registerCommand } from "@/shell/commands/registry";

import { parseReferences } from "./editor/references.logic";
import { injectIndexedDB } from "@/runtime/sendOutbox";
import { subscribeTimelineEnd } from "@/chat/actions";
import { Composer } from "./Composer";
import { readDraft, resolveKeyIntent } from "./composer.logic";

const sendMessage = vi.fn();
const searchFiles = vi.fn();
const searchSymbols = vi.fn();
const createThread = vi.fn();
const uploadAttachment = vi.fn();
const setThreadHarness = vi.fn();
const interruptThread = vi.fn();
const warmThread = vi.fn();
const setThreadProject = vi.fn();
const doctorCall = vi.fn();
const respondQuestion = vi.fn();
const setSettings = vi.fn((..._args: unknown[]) => Promise.resolve(null));
const callForSession = vi.fn((..._args: unknown[]) => Promise.resolve(null as unknown));
let checkpointValue: number | null = null;

vi.mock("@/runtime/relay", () => ({
  useCheckpoint: () => checkpointValue,
  continueOnDevice: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/runtime/api", () => ({
  api: {
    sendMessage: (...args: unknown[]) => sendMessage(...args),
    searchFiles: (...args: unknown[]) => searchFiles(...args),
    searchSymbols: (...args: unknown[]) => searchSymbols(...args),
    createThread: (...args: unknown[]) => createThread(...args),
    uploadAttachment: (...args: unknown[]) => uploadAttachment(...args),
    setThreadOption: () => Promise.resolve(null),
    setThreadPermission: () => Promise.resolve(null),
    setThreadHarness: (...args: unknown[]) => setThreadHarness(...args),
    interruptThread: (...args: unknown[]) => interruptThread(...args),
    warmThread: (...args: unknown[]) => warmThread(...args),
    setThreadProject: (...args: unknown[]) => setThreadProject(...args),
    respondQuestion: (...args: unknown[]) => respondQuestion(...args),
    setSettings: (...args: unknown[]) => setSettings(...args),
    branches: () => Promise.resolve({ current: "main", local: ["main"] }),
    triageThread: () => Promise.resolve(null),
    unsubscribeThread: () => Promise.resolve(null),
  },
  call: (...args: unknown[]) => doctorCall(...args),
  callForSession: (...args: unknown[]) => callForSession(...args),
}));

// The real sign-in button and terminal dialog pull in the PTY stack; the composer's wiring is what these tests cover.
vi.mock("@/settings/harness/HarnessAction", () => ({
  HarnessActionButton: ({ harness, name, kind, onAction }: {
    harness: string;
    name: string;
    kind: string;
    onAction: (action: { harness: string; name: string; kind: string }) => void;
  }) => (
    <button type="button" aria-label={`Sign in to ${name}`} onClick={() => onAction({ harness, name, kind })}>
      Sign in
    </button>
  ),
  HarnessTerminal: ({ action }: { action: { harness: string; name: string; kind: string } | null }) =>
    action === null ? null : <div data-testid="harness-terminal" />,
}));

/** The branch chip reads the folder's branches through React Query, so every composer needs a client. */
function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderPlain(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

vi.mock("./upload", () => ({ uploadAttachment: () => Promise.resolve({ id: "a1", name: "x", mime: "", bytes: 1 }) }));

// --- Minimal in-memory IndexedDB fake ---
// happy-dom provides no indexedDB, and every send now persists to the durable outbox before the draft clears. This
// fake covers only the surface sendOutbox.ts uses: open with version upgrades, transactions, get/getAll/put/delete,
// and index getAll by key. Request callbacks fire as microtasks; transaction completion fires as a macrotask.

class FakeRequest {
  result: unknown = undefined;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;

  succeed(result: unknown): void {
    this.result = result;
    queueMicrotask(() => this.onsuccess?.());
  }

  fail(error: Error): void {
    this.error = error;
    queueMicrotask(() => this.onerror?.());
  }
}

class FakeObjectStore {
  readonly data = new Map<string, unknown>();
  readonly indexes = new Map<string, string | string[]>();
  readonly keyPath: string | string[];
  failWrites = false;
  tx: FakeTransaction | null = null;

  constructor(keyPath: string | string[]) {
    this.keyPath = keyPath;
  }

  createIndex(name: string, keyPath: string | string[]): void {
    this.indexes.set(name, keyPath);
  }

  private static extract(value: unknown, keyPath: string | string[]): unknown {
    if (typeof keyPath === "string") return (value as Record<string, unknown>)[keyPath];
    return keyPath.map((key) => (value as Record<string, unknown>)[key]);
  }

  private keyOf(value: unknown): string {
    return JSON.stringify(FakeObjectStore.extract(value, this.keyPath));
  }

  get(key: unknown): FakeRequest {
    const req = new FakeRequest();
    req.succeed(this.data.get(JSON.stringify(key)));
    return req;
  }

  getAll(): FakeRequest {
    const req = new FakeRequest();
    req.succeed([...this.data.values()]);
    return req;
  }

  put(value: unknown): FakeRequest {
    const req = new FakeRequest();
    const tx = this.tx;
    if (this.failWrites) {
      const error = new Error("put failed");
      req.fail(error);
      // A failed request aborts its transaction.
      queueMicrotask(() => {
        if (tx !== null) {
          tx.error = error;
          tx.onabort?.();
        }
      });
      return req;
    }
    this.data.set(this.keyOf(value), value);
    req.succeed(undefined);
    return req;
  }

  delete(key: unknown): FakeRequest {
    const req = new FakeRequest();
    this.data.delete(JSON.stringify(key));
    req.succeed(undefined);
    return req;
  }

  index(name: string): { getAll: (query: unknown) => FakeRequest } {
    const keyPath = this.indexes.get(name);
    if (keyPath === undefined) throw new Error(`Unknown index: ${name}`);
    return {
      getAll: (query: unknown) => {
        const req = new FakeRequest();
        const wanted = JSON.stringify(query);
        req.succeed(
          [...this.data.values()].filter((value) => JSON.stringify(FakeObjectStore.extract(value, keyPath)) === wanted),
        );
        return req;
      },
    };
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  private readonly db: FakeDatabase;

  constructor(db: FakeDatabase, _storeNames: string[]) {
    this.db = db;
    // Complete after all microtask-based request callbacks have settled.
    setTimeout(() => this.oncomplete?.(), 0);
  }

  objectStore(name: string): FakeObjectStore {
    const store = this.db.stores.get(name);
    if (!store) throw new Error(`Unknown object store: ${name}`);
    store.tx = this;
    return store;
  }
}

class FakeDatabase {
  readonly stores = new Map<string, FakeObjectStore>();
  version: number;

  constructor(version: number) {
    this.version = version;
  }

  get objectStoreNames(): { contains: (name: string) => boolean } {
    return { contains: (name) => this.stores.has(name) };
  }

  createObjectStore(name: string, opts: { keyPath: string | string[] }): FakeObjectStore {
    const store = new FakeObjectStore(opts.keyPath);
    this.stores.set(name, store);
    return store;
  }

  transaction(storeNames: string | string[], _mode: string): FakeTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeTransaction(this, names);
  }
}

const fakeDatabases = new Map<string, FakeDatabase>();

function makeFakeFactory(): { open: (name: string, version: number) => FakeRequest } {
  return {
    open(name: string, version: number): FakeRequest {
      const req = new FakeRequest();
      queueMicrotask(() => {
        let db = fakeDatabases.get(name);
        const isUpgrade = !db || db.version < version;
        if (!db) {
          db = new FakeDatabase(version);
          fakeDatabases.set(name, db);
        } else if (isUpgrade) {
          db.version = version;
        }
        req.result = db;
        if (isUpgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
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
    status: "idle",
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
    context: { used: 42_000, size: 200_000 },
    native: false,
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
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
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
        models: [{ id: "opus", name: "Opus", efforts: ["low", "high"] }],
        efforts: ["low", "high"],
        permissions: ["read-only", "auto", "full-access"],
        capabilities: [],
        steering: "active",
        steeringInterruptsTools: false,
        steeringAcceptsAttachments: true,
        commands: [],
      },
    ],
  });
}

beforeEach(() => {
  fakeDatabases.clear();
  injectIndexedDB(makeFakeFactory() as unknown as IDBFactory);
  sendMessage.mockReset().mockResolvedValue({ queued: false });
  searchFiles.mockReset().mockResolvedValue([]);
  createThread.mockReset();
  uploadAttachment.mockReset();
  setThreadHarness.mockReset().mockResolvedValue(null);
  interruptThread.mockReset().mockResolvedValue(null);
  warmThread.mockReset().mockResolvedValue(null);
  setThreadProject.mockReset().mockResolvedValue(null);
  doctorCall.mockReset().mockResolvedValue({});
  respondQuestion.mockReset().mockResolvedValue(true);
  checkpointValue = null;
  useComposerDraft.setState({ pending: {}, handoff: {} });
  useNewSessionTarget.setState({ hostId: null, projectId: null, explicitHost: false, explicitProject: false, attachmentHostId: null, picked: {} });
  useSelection.setState({ threadId: null });
  usePendingSends.setState({ byThread: {}, starting: null });
  useResolvedRequests.setState({ byThread: {} });
  useAppStore.setState({ threads: {}, details: {}, projects: [], harnesses: [], environments: {}, threadHosts: {}, primaryHostId: null });
  localStorage.clear();
});

/** The TipTap editor behind the box: TipTap keeps it on the element it edits. */
function editorOf(box: HTMLElement): Editor {
  return (box as HTMLElement & { editor: Editor }).editor;
}

/** Replaces what the box holds, as typing would, leaving the caret at the end so a `/` or `@` menu can open. */
function type(box: HTMLElement, text: string): void {
  act(() => {
    editorOf(box).chain().clearContent().insertContent(text).run();
  });
}

/** Mounted the way a pane mounts it, with no provider of its own above it. */
function renderComposer() {
  return render(<Composer threadId="t1" />);
}

afterEach(cleanup);

describe("Composer", () => {
  it("suggests another agent and stages the switch", async () => {
    seed();
    useAppStore.setState((current) => ({
      harnesses: [...current.harnesses, { ...current.harnesses[0]!, harness: "codex", name: "Codex", models: [{ id: "gpt", name: "GPT", efforts: [] }] }],
    }));
    callForSession.mockImplementation((method: unknown) => Promise.resolve(method === "intelligence.nudge"
      ? { kind: "limit", text: "Claude Code has 8% of its 5-hour limit left. Codex has 70%.", harness: "codex", model: "gpt" }
      : null));
    renderComposer();
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Codex" }));
    expect(useComposerDraft.getState().handoff.t1?.harness).toBe("codex");
    expect(screen.queryByText(/8% of its 5-hour limit/)).toBeNull();
    callForSession.mockImplementation(() => Promise.resolve(null));
  });

  it("leaves the Enter that confirms an input method's word to the input method", () => {
    seed();
    sendMessage.mockClear();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "日本");
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(box.textContent).toContain("日本");
  });

  it("closes a menu that matches nothing on Escape", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "/zzzz");
    await screen.findByText(/No command matches/);
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(/No command matches/)).toBeNull());
  });

  it("sends on Enter and empties the box", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "ship it");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage).toHaveBeenCalledWith({
      threadId: "t1",
      text: "ship it",
      attachments: [],
      steer: false,
    });
    await waitFor(() => expect(editorOf(box).isEmpty).toBe(true));
    // The hint is back without a click.
    expect(box.closest("[data-empty]")).not.toBeNull();
  });

  it("keeps the draft when the outbox cannot persist the send", async () => {
  seed();
  const { projects, harnesses, threads } = useAppStore.getState();
  useAppStore.setState({
    environments: { h: { id: "h", name: "here", url: "", address: null, isLocal: true, status: "open", welcome: null, projects, threads, harnesses, usage: [], settings: null, peers: [] } },
    threadHosts: { t1: "h" },
    primaryHostId: "h",
  });
  renderComposer();
  // The outbox write fails — quota exceeded, say. The draft must survive, because the row never landed.
  await waitFor(() => expect(fakeDatabases.get("m4code.outbox")).toBeDefined());
  const commands = fakeDatabases.get("m4code.outbox")?.stores.get("commands");
  expect(commands).toBeDefined();
  if (commands) commands.failWrites = true;
  const errorToast = vi.spyOn(toast, "error").mockImplementation((() => "") as never);
  try {
    const box = screen.getByLabelText("Message the agent");
    type(box, "ship it");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(errorToast).toHaveBeenCalled());
    expect(sendMessage).not.toHaveBeenCalled();
    expect(editorOf(box).getText()).toBe("ship it");
    expect(usePendingSends.getState().byThread.t1).toBeUndefined();
  } finally {
    errorToast.mockRestore();
  }
});

it("puts a refused message back in the box, ahead of anything typed since", async () => {
    seed();
    let refuse: (error: Error) => void = () => undefined;
    sendMessage.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "first try");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(editorOf(box).isEmpty).toBe(true));
    type(box, "and more");
    await act(async () => refuse(new Error("offline")));
    expect(editorOf(box).getText({ blockSeparator: "\n" })).toBe("first try\nand more");
  });

  it("keeps a message refused after its session left the screen in that session's draft", async () => {
    seed();
    localStorage.clear();
    let refuse: (error: Error) => void = () => undefined;
    sendMessage.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const view = renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "sent before the switch");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => refuse(new Error("offline")));
    expect(readDraft(localStorage, "t1")).toContain("sent before the switch");
  });

  it("hands a message refused after a switch away and back to the composer now on screen", async () => {
    seed();
    let refuse: (error: Error) => void = () => undefined;
    sendMessage.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const view = renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "sent before the switch");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    view.unmount();
    useSelection.setState({ threadId: "t1" });
    await act(async () => refuse(new Error("offline")));
    expect(useComposerDraft.getState().take("t1")).toEqual([
      { kind: "message", doc: expect.objectContaining({ content: [{ type: "paragraph", content: [{ type: "text", text: "sent before the switch" }] }] }) },
    ]);
    useSelection.setState({ threadId: null });
  });

  it("steers on Enter and queues on Mod+Enter while the session works", async () => {
    seed({ status: "working" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    type(box, "one more thing");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ steer: true });

    type(box, "actually");
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ text: "actually", steer: false });
  });

  it("sends once when Enter is pressed twice", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "ship it");

    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  });

  it("starts one session when Enter is pressed twice on home", async () => {
    seed();
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");

    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
  });

  it("keeps what is written while a session is made, and stays where the writer went", async () => {
    seed();
    let made: (thread: { id: string }) => void = () => undefined;
    let refuse: (error: Error) => void = () => undefined;
    createThread.mockReturnValueOnce(new Promise((resolve) => (made = resolve)));
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "first");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    type(box, "next idea");
    useSelection.setState({ threadId: "t1" });
    await act(async () => made({ id: "t2" }));
    expect(box.textContent).toBe("next idea");
    expect(useSelection.getState().threadId).toBe("t1");

    useSelection.setState({ threadId: null });
    createThread.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(2));
    await act(async () => refuse(new Error("offline")));
    expect(box.textContent).toBe("next idea");
  });

  it("shows the first message in a starting session at once, and only once", async () => {
    seed();
    let made: (thread: { id: string }) => void = () => undefined;
    createThread.mockReturnValueOnce(new Promise((resolve) => (made = resolve)));
    render(<Home />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(editorOf(box).isEmpty).toBe(true);
    expect(screen.getByLabelText("First message")).toBe(box);
    expect(screen.getByLabelText("Conversation")).toBeTruthy();
    expect(usePendingSends.getState().starting).not.toBeNull();
    expect(usePendingSends.getState().byThread[usePendingSends.getState().starting!.key]).toEqual([
      expect.objectContaining({ text: "build it" }),
    ]);
    expect(useSelection.getState().threadId).toBeNull();
    expect(localStorage.getItem("m4code.selection.threadId")).toBeNull();

    // Typing the next idea and pressing Enter while the first session is being made must not start another.
    type(box, "next idea");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(usePendingSends.getState().byThread).toHaveProperty(
      usePendingSends.getState().starting!.key,
      [expect.objectContaining({ text: "build it" })],
    );

    await act(async () => made({ id: "t2" }));
    expect(useSelection.getState().threadId).toBe("t2");
    expect(usePendingSends.getState().starting).toBeNull();
    expect(usePendingSends.getState().byThread.t2).toEqual([expect.objectContaining({ text: "build it", threadId: "t2" })]);
    expect(Object.values(usePendingSends.getState().byThread).flat()).toHaveLength(1);
  });

  it("returns a refused new session's text and files to the box and says why", async () => {
    seed();
    localStorage.clear();
    let refuse: (error: Error) => void = () => undefined;
    createThread.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    uploadAttachment.mockResolvedValue({ id: "a1", name: "notes.txt", mime: "text/plain", bytes: 1 });
    const errorToast = vi.spyOn(toast, "error").mockImplementation((() => "") as never);
    try {
      const { container } = render(<Home />);
      const box = screen.getByLabelText("First message");
      type(box, "first try");
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
      });
      await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText(/Uploading/)).toBeNull());

      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
      expect(usePendingSends.getState().starting).not.toBeNull();
      expect(screen.getByLabelText("Conversation")).toBeTruthy();

      await act(async () => refuse(new Error("disk full")));
      expect(usePendingSends.getState().starting).toBeNull();
      expect(usePendingSends.getState().byThread).toEqual({});
      expect(useSelection.getState().threadId).toBeNull();
      expect(localStorage.getItem("m4code.selection.threadId")).toBeNull();
      expect(screen.queryByLabelText("Conversation")).toBeNull();
      expect(editorOf(box).getText({ blockSeparator: "\n" })).toContain("first try");
      expect(JSON.stringify(editorOf(box).getJSON())).toContain('"id":"a1"');
      expect(errorToast).toHaveBeenCalledWith("Could not start the session", { description: "disk full" });
    } finally {
      errorToast.mockRestore();
    }
  });

  it("keeps another session chosen while a new session is being made", async () => {
    seed();
    let made: (thread: { id: string }) => void = () => undefined;
    createThread.mockReturnValueOnce(new Promise((resolve) => (made = resolve)));
    render(<Home />);
    const box = screen.getByLabelText("First message");
    type(box, "first");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(usePendingSends.getState().starting).not.toBeNull();

    useSelection.getState().select("t1");
    await act(async () => made({ id: "t2" }));
    expect(useSelection.getState().threadId).toBe("t1");
    expect(usePendingSends.getState().starting).toBeNull();
    expect(usePendingSends.getState().byThread.t2).toEqual([expect.objectContaining({ text: "first" })]);
    expect(Object.keys(usePendingSends.getState().byThread)).toEqual(["t2"]);
  });

  it("starts a second new session right after the first", async () => {
    seed();
    localStorage.clear();
    createThread.mockResolvedValueOnce({ id: "t2" }).mockResolvedValueOnce({ id: "t3" });
    render(<Home />);
    const box = screen.getByLabelText("First message");
    type(box, "one");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(useSelection.getState().threadId).toBe("t2"));
    expect(usePendingSends.getState().byThread.t2?.[0]?.text).toBe("one");

    act(() => startNewSession(null));
    expect(useSelection.getState().threadId).toBeNull();
    type(box, "two");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useSelection.getState().threadId).toBe("t3"));
    expect(usePendingSends.getState().byThread.t3?.[0]?.text).toBe("two");
    expect(usePendingSends.getState().byThread.t2?.[0]?.text).toBe("one");
    expect(usePendingSends.getState().starting).toBeNull();
  });

  it("waits for an upload before sending", async () => {
    seed();
    let finish: ((attachment: Attachment) => void) | null = null;
    uploadAttachment.mockImplementation(
      () => new Promise<Attachment>((resolve) => (finish = resolve)),
    );
    const { container } = render(<Composer threadId="t1" />);
    const box = screen.getByLabelText("Message the agent");
    type(box, "look at this");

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

  it("stops the turn on Esc from the box, where the focus usually is", () => {
    seed({ status: "working" });
    renderComposer();
    fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Escape" });
    expect(interruptThread).toHaveBeenCalledWith("t1");
  });

  it("leaves Esc alone while the session is idle", () => {
    usePendingSends.setState({ byThread: {} });
    seed({ status: "idle" });
    renderComposer();
    fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Escape" });
    expect(interruptThread).not.toHaveBeenCalled();
  });

  it("keeps a follow-up typed before a question separate from the answer", async () => {
    seed({ status: "working" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "Run the suite afterwards");
    const pending: ThreadState["pending"] = [{
      id: "q", kind: "question", title: "Colour?", fields: [{
        title: "Colour?", field: "colour", kind: "Choice",
        options: [{ label: "Red", value: "red", description: null }],
        note: { field: "comment", value: "None of the above" },
      }],
    }];
    act(() => useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } }));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ text: "Run the suite afterwards" });
  });

  it("dismisses a pending question when a normal message is sent, leaving permissions", async () => {
    seed({ status: "working" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "Run the suite afterwards");
    const question = {
      id: "q", kind: "question" as const, title: "Colour?", fields: [{
        title: "Colour?", field: "colour", kind: "Choice" as const,
        options: [{ label: "Red", value: "red", description: null }],
        note: { field: "comment", value: "None of the above" },
      }],
    };
    const permission = {
      id: "p", kind: "permission" as const, title: "Run?", tool: null,
      options: [{ id: "yes", name: "Allow", kind: "allow_once" }],
    };
    const pending: ThreadState["pending"] = [question, permission];
    act(() => useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } }));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().details.t1?.state?.pending).toEqual([permission]);
    expect(useResolvedRequests.getState().byThread.t1).toEqual([
      expect.objectContaining({ id: "q", kind: "question", title: "Colour?", outcome: "declined", detail: null }),
    ]);
  });

  it("points at the waiting request in the timeline instead of docking its card", () => {
    seed();
    const pending: ThreadState["pending"] = [
      {
        id: "q", kind: "question", title: "Colour?", fields: [{
          title: "Colour?", field: "colour", kind: "Choice",
          options: [{ label: "Red", value: "red", description: null }],
          note: { field: "comment", value: "None of the above" },
        }],
      },
      { id: "p", kind: "permission", title: "Run?", tool: null, options: [{ id: "yes", name: "Allow", kind: "allow_once" }] },
    ];
    act(() => useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } }));
    renderComposer();
    // The card itself has moved to the timeline; the box only says what is waiting and where to find it.
    expect(document.querySelector("[data-pending-request]")).toBeNull();
    expect(screen.getByText(/Question waiting for your answer \(\+1 more\)/)).toBeTruthy();
    const jumped: string[] = [];
    const unsubscribe = subscribeTimelineEnd("t1", () => jumped.push("t1"));
    fireEvent.click(screen.getByRole("button", { name: "Jump to question" }));
    expect(jumped).toEqual(["t1"]);
    unsubscribe();
  });

  it("warns against typing a secret into the box the agent reads", () => {
    seed();
    const pending: ThreadState["pending"] = [{
      id: "q", kind: "question", title: "Password needed", fields: [{
        title: "To install jq", field: "answer", kind: { Secret: { command: "ls", folder: "/", admin: false } }, options: [], note: null,
      }],
    }];
    act(() => useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } }));
    renderComposer();
    expect(screen.getByText("Type it on the card, not here")).toBeTruthy();
    expect(document.body.innerHTML).toContain("no secrets here");
  });

  it("names an approval waiting in the timeline", () => {
    seed();
    const pending: ThreadState["pending"] = [
      { id: "p", kind: "permission", title: "Run?", tool: null, options: [{ id: "yes", name: "Allow", kind: "allow_once" }] },
    ];
    act(() => useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } }));
    renderComposer();
    expect(screen.getByText("Approval needed to continue")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Jump to request" })).toBeTruthy();
  });

  it("treats a pending approval as a busy session", async () => {
    seed({ status: "needsYou" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    expect(screen.getByLabelText("Stop the turn")).toBeTruthy();
    type(box, "go ahead");
    expect(screen.getByLabelText("Steer message")).toBeTruthy();
    // Holding the command key shows what Mod+Enter would do.
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(screen.getByLabelText("Queue message")).toBeTruthy();
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(screen.getByLabelText("Steer message")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ steer: true });

    type(box, "actually, wait");
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ steer: false });
  });

  it("searches the chosen project for @ mentions on home", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "read @src");

    expect(await screen.findByRole("option", { name: /main\.ts/ })).toBeTruthy();
    expect(searchFiles).toHaveBeenCalledWith("/work/one", "src", 20);
  });

  it("starts a session with no project once that is picked", async () => {
    seed();
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    fireEvent.click(screen.getByLabelText("Project: One"));
    fireEvent.click(await screen.findByRole("option", { name: /No project/ }));
    expect(screen.getByLabelText("Project: No project")).toBeTruthy();
    const box = screen.getByLabelText("First message");
    type(box, "just talk @src");
    expect(screen.queryByLabelText(/branch/i)).toBeNull();
    expect(searchFiles).not.toHaveBeenCalled();
    type(box, "just talk");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(createThread.mock.calls[0]?.[0]).toMatchObject({ cwd: null, worktree: false, prompt: "just talk" });
  });

  it("shows the real current branch on load without opening the branch picker", async () => {
    seed();
    renderComposer();
    expect(await screen.findByLabelText("Branch: main")).toBeTruthy();
  });

  it("starts without a project when there is none to start in", async () => {
    seed();
    useAppStore.setState({ projects: [], threads: {} });
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    expect(screen.getByLabelText("Project: No project")).toBeTruthy();
    const box = screen.getByLabelText("First message");
    type(box, "hi");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread.mock.calls[0]?.[0]).toMatchObject({ cwd: null }));
  });

  /** An open session on a desktop this client is connected to, the only kind that can be moved. */
  const openConnected = (overrides: Partial<ThreadSummary>) => {
    seed(overrides);
    const { projects, harnesses, threads } = useAppStore.getState();
    useAppStore.setState({
      environments: { h: { id: "h", name: "here", url: "", address: null, isLocal: true, status: "open", welcome: null, projects, threads, harnesses, usage: [], settings: null, peers: [] } },
      threadHosts: { t1: "h" },
      primaryHostId: "h",
    });
    renderComposer();
  };

  it("moves an open session with no project into the one picked", async () => {
    openConnected({ projectId: null, cwd: "/data/chats/t1" });
    fireEvent.click(screen.getByLabelText("Project: No project"));
    expect(screen.queryByRole("option", { name: /No project/ })).toBeNull();
    fireEvent.click(await screen.findByRole("option", { name: /One/ }));

    expect(setThreadProject).toHaveBeenCalledWith("t1", "p1");
  });

  it("offers no move for a subagent, and disables project rows while a turn runs", () => {
    openConnected({ status: "working" });
    // The chip stays clickable; the menu opens with every project row disabled.
    const chip = screen.getByLabelText("Project: One") as HTMLButtonElement;
    expect(chip.disabled).toBe(false);
    fireEvent.click(chip);
    const option = screen.getByRole("option", { name: /One/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Session is working").length).toBeGreaterThan(0);
    cleanup();
    openConnected({ parentId: "p" });
    expect(screen.getByLabelText("Project: One").tagName).toBe("SPAN");
  });

  it("keeps the line break on Shift+Enter without sending", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "line");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("starts a new block on Shift+Enter, so a typed bullet becomes a list and the next Shift+Enter a new item", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    const editor = editorOf(box);
    type(box, "intro");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    act(() => {
      editor.chain().insertContent("first").toggleBulletList().run();
    });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    act(() => {
      editor.chain().insertContent("second").run();
    });
    const [intro, list] = editor.getJSON().content ?? [];
    expect(intro?.type).toBe("paragraph");
    expect(list?.type).toBe("bulletList");
    expect(list?.content).toHaveLength(2);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("opens the slash menu and inserts the picked command", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "/comp");

    const option = await screen.findByRole("option", { name: /\/compact/ });
    expect(option).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(editorOf(box).getText()).toBe("/compact "));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("queues a slash command after leading whitespace or a blank leading block", async () => {
    seed({ status: "working" });
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    type(box, " /review");
    expect(screen.getByLabelText("Queue message")).toBeTruthy();

    act(() => {
      editorOf(box).commands.setContent({
        type: "doc",
        content: [
          { type: "paragraph" },
          { type: "paragraph", content: [{ type: "text", text: "/review" }] },
        ],
      });
    });
    expect(screen.getByLabelText("Queue message")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ text: "/review", steer: false });
  });

  it("queues a restored slash-command draft with a blank leading line", async () => {
    seed({ status: "working" });
    localStorage.setItem("m4code.composer.draft.t1", "\n/review");
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    expect(screen.getByLabelText("Queue message")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ text: "/review", steer: false });
  });

  it("keeps a shared blob preview alive until the last mounted composer lets it go", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    seed();
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "attachmentRef",
              attrs: { id: "a1", name: "shot.png", mime: "image/png", preview: "blob:shared", index: 1 },
            },
          ],
        },
      ],
    };
    localStorage.setItem("m4code.composer.draft.t1", JSON.stringify(doc));
    const first = renderComposer();
    const second = renderComposer();
    const [firstBox, secondBox] = screen.getAllByLabelText("Message the agent");

    act(() => {
      editorOf(firstBox!).chain().clearContent().run();
    });
    first.unmount();
    expect(revoke).not.toHaveBeenCalledWith("blob:shared");

    act(() => {
      editorOf(secondBox!).chain().clearContent().run();
    });
    second.unmount();
    expect(revoke).toHaveBeenCalledWith("blob:shared");
    revoke.mockRestore();
  });

  it("renders the composer menu in a custom ScrollArea and keeps slash command names from shrinking", async () => {
    seed();
    useAppStore.setState((current) => ({
      threads: { ...current.threads, t9: summary({ id: "t9", title: "A very long session title about menus" }) },
    }));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");

    type(box, "/comp");
    const slashOption = await screen.findByRole("option", { name: /\/compact/ });
    expect(slashOption.closest('[data-slot="scroll-area-viewport"]')).toBeTruthy();
    const [slashTitle, slashSubtitle] = slashOption.querySelectorAll("span");
    expect(slashTitle?.className).toContain("shrink-0");
    expect(slashSubtitle?.className).toContain("min-w-0");
    expect(slashSubtitle?.className).toContain("flex-1");

    type(box, "@menus");
    const sessionOption = await screen.findByRole("option", { name: /A very long session title/ });
    expect(sessionOption.closest('[data-slot="scroll-area-viewport"]')).toBeTruthy();
    const [sessionTitle, sessionSubtitle] = sessionOption.querySelectorAll("span");
    expect(sessionTitle?.className).toContain("min-w-0");
    expect(sessionTitle?.className).not.toContain("shrink-0");
    expect(sessionSubtitle?.className).toContain("shrink-0");
  });

  it("searches project files for an @ mention", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "read @src");

    const option = await screen.findByRole("option", { name: /main\.ts/ });
    expect(option).toBeTruthy();
    expect(searchFiles).toHaveBeenCalledWith("/work/one", "src", 20);
  });

  describe("starting a closed session's agent while its message is written", () => {
    const connect = (hostStatus: "open" | "reconnecting", status: ThreadSummary["status"]) => {
      seed({ status });
      useAppStore.getState().upsertEnvironment({ id: "h", status: hostStatus });
      useAppStore.setState({ threads: { t1: summary({ status }) }, threadHosts: { t1: "h" } });
      renderComposer();
      return screen.getByLabelText("Message the agent");
    };
    afterEach(() => useAppStore.setState({ environments: {}, threadHosts: {}, primaryHostId: null }));

    it("asks once, on the first thing typed", () => {
      const box = connect("open", "stopped");
      expect(warmThread).not.toHaveBeenCalled();
      type(box, "h");
      type(box, "he");
      expect(warmThread.mock.calls).toEqual([["t1"]]);
    });

    it.each([["open", "idle"], ["reconnecting", "stopped"]] as const)("leaves it alone with the host %s and the session %s", (host, status) => {
      type(connect(host, status), `to ${host} ${status}`);
      expect(warmThread).not.toHaveBeenCalled();
    });
  });

  it("keeps the matches it has, narrowed to what is typed, while the next search is out", async () => {
    seed();
    searchFiles.mockResolvedValueOnce(["src/main.ts", "src/other.ts"]).mockReturnValue(new Promise(() => {}));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "@src/");
    await screen.findByRole("option", { name: /other\.ts/ });
    type(box, "@src/m");
    expect(screen.getByRole("option", { name: /main\.ts/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /other\.ts/ })).toBeNull();
    // Another folder's files are not this one's matches.
    act(() => useAppStore.setState((state) => ({ threads: { t1: { ...state.threads.t1!, cwd: "/work/two" } } })));
    expect(screen.queryByRole("option", { name: /main\.ts/ })).toBeNull();
  });

  it("sends a picked file at its line range as a path the agent reads", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "look at @main.ts:12-30");

    expect(await screen.findByRole("option", { name: /main\.ts:12-30/ })).toBeTruthy();
    expect(searchFiles).toHaveBeenCalledWith("/work/one", "main.ts", 20);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(editorOf(box).getJSON().content?.[0].content?.[1]?.type).toBe("fileRef"));

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe("look at @src/main.ts:12-30");
  });

  it("sends on Enter once a spaced mention matches nothing", async () => {
    seed();
    searchFiles.mockResolvedValue(["src/main.ts"]);
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "@src/main.ts is stale");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe("@src/main.ts is stale");
  });

  it("keeps a menu closed by Escape closed while the same mention is typed on", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "@ma");
    fireEvent.keyDown(box, { key: "Escape" });
    type(box, "@mai");
    expect(screen.queryByRole("listbox")).toBeNull();
    type(box, "plain");
    type(box, "@ma");
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("takes a session dropped on it as a reference, a space after the word before", async () => {
    seed();
    useAppStore.setState((current) => ({ threads: { ...current.threads, t9: summary({ id: "t9", title: "Fix the parser" }) } }));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "see");
    act(() => useComposerDraft.getState().insert("t1", { kind: "session", id: "t9" }));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe('see the m4code session "Fix the parser" (id t9; read it with read_code_session)');
  });

  describe("a session menu that stays put", () => {
    const sessions = () => {
      seed();
      useAppStore.setState((current) => ({
        threads: {
          ...current.threads,
          old: summary({ id: "old", title: "Parser one", lastActivity: 1 }),
          new: summary({ id: "new", title: "Parser two", lastActivity: 2 }),
        },
      }));
      renderComposer();
      return screen.getByLabelText("Message the agent");
    };
    const listed = () => screen.getAllByRole("option").map((option) => option.querySelector("span")?.textContent);

    it("keeps the order it opened with while sessions work on", () => {
      const box = sessions();
      type(box, "@parser");
      expect(listed()).toEqual(["Parser two", "Parser one"]);
      act(() =>
        useAppStore.setState((current) => ({
          threads: {
            ...current.threads,
            old: { ...current.threads.old!, lastActivity: 50 },
            late: summary({ id: "late", title: "Parser three", lastActivity: 99 }),
          },
        })),
      );
      type(box, "@parse");
      expect(listed()).toEqual(["Parser two", "Parser one", "Parser three"]);
    });

    it("sends on Enter after a trailing space, and picks on Tab", async () => {
      const box = sessions();
      type(box, "@parser ");
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      expect(sendMessage.mock.calls[0][0].text).toBe("@parser");
      type(box, "@parser ");
      fireEvent.keyDown(box, { key: "Tab" });
      await waitFor(() => expect(editorOf(box).getJSON().content?.[0].content?.[0]?.type).toBe("sessionRef"));
    });

    it("picks on Enter after a trailing space once the arrows have chosen", async () => {
      const box = sessions();
      type(box, "@parser ");
      fireEvent.keyDown(box, { key: "ArrowDown" });
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(editorOf(box).getJSON().content?.[0].content?.[0]).toMatchObject({ attrs: { id: "old" } }));
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("a dropped session", () => {
    const start = () => {
      seed();
      useAppStore.setState((current) => ({ threads: { ...current.threads, t9: summary({ id: "t9", title: "Fix the parser" }) } }));
      renderComposer();
      return screen.getByLabelText("Message the agent");
    };
    const drop = () => act(() => useComposerDraft.getState().insert("t1", { kind: "session", id: "t9" }));

    it("goes after a selection rather than over it", () => {
      const box = start();
      type(box, "keep this");
      act(() => void editorOf(box).commands.setTextSelection({ from: 6, to: 10 }));
      drop();
      expect(editorOf(box).getText()).toContain("keep this");
      expect(JSON.stringify(editorOf(box).getJSON())).toContain('"sessionRef"');
    });

    it("goes under a code block the caret is in", () => {
      const box = start();
      act(() => void editorOf(box).commands.setContent({ type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: "x" }] }] }));
      act(() => void editorOf(box).commands.setTextSelection(2));
      drop();
      expect(editorOf(box).getJSON().content?.[0]).toMatchObject({ type: "codeBlock", content: [{ text: "x" }] });
      expect(JSON.stringify(editorOf(box).getJSON())).toContain('"sessionRef"');
    });
  });

  it("keeps a dismissed menu closed through selecting text in its mention", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "@ma");
    fireEvent.keyDown(box, { key: "Escape" });
    act(() => void editorOf(box).commands.setTextSelection({ from: 3, to: 4 }));
    act(() => void editorOf(box).commands.insertContent("e"));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("offers nothing to add when nothing matches", () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "@zzzz");
    expect(screen.getByText("close")).toBeTruthy();
    expect(screen.queryByText("add")).toBeNull();
  });

  it("does not search every file for a symbol name with a space in it", async () => {
    seed();
    renderComposer();
    type(screen.getByLabelText("Message the agent"), "@#foo bar");
    await act(() => new Promise((done) => setTimeout(done, 200)));
    expect(searchSymbols).not.toHaveBeenCalled();
  });

  it("names another session and tells the agent how to read it", async () => {
    seed();
    useAppStore.setState((current) => ({
      threads: { ...current.threads, t9: summary({ id: "t9", title: "Fix the parser" }) },
    }));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "as in @parser");

    fireEvent.mouseDown(await screen.findByRole("option", { name: /Fix the parser/ }));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe(
      'as in the m4code session "Fix the parser" (id t9; read it with read_code_session)',
    );
  });

  it("names a session on another computer with that computer, which the agent needs to find it", async () => {
    seed();
    const env = (id: string, name: string) => ({
      id, name, url: "", address: null, isLocal: id === "here", status: "open" as const, welcome: null, projects: [], threads: {},
      harnesses: [], usage: [], settings: null, peers: [],
    });
    useAppStore.setState((current) => ({
      threads: { ...current.threads, t9: summary({ id: "t9", title: "Fix the parser", projectId: "unknown", cwd: "/Users/me/tools" }) },
      threadHosts: { t1: "here", t9: "there" },
      environments: { here: env("here", "studio"), there: env("there", "buzzard") },
      primaryHostId: "here",
    }));
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    type(box, "as in @buzzard");

    const option = await screen.findByRole("option", { name: /Fix the parser/ });
    expect(option.textContent).toContain("tools · buzzard");
    fireEvent.mouseDown(option);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    const sent = sendMessage.mock.calls[0][0].text as string;
    expect(sent).toBe('as in the m4code session "Fix the parser" (id t9 on device "buzzard"; read it with read_code_session)');
    expect(parseReferences(sent)[1]).toEqual({ kind: "session", id: "t9", title: "Fix the parser", device: "buzzard" });
  });

  it("keeps the news that a new session is working when it comes before the answer that made it", async () => {
    seed();
    const env = {
      id: "there", name: "buzzard", url: "", address: null, isLocal: false, status: "open" as const, welcome: null,
      projects: useAppStore.getState().projects, threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
    };
    useAppStore.setState({ environments: { there: env }, primaryHostId: "there" });
    createThread.mockImplementation(async () => {
      useAppStore.getState().applyEnvironmentEvent("there", { type: "thread", seq: 5, thread: summary({ id: "t2", status: "working" }) });
      return summary({ id: "t2", status: "stopped" });
    });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(usePendingSends.getState().byThread.t2).toBeDefined());
    expect(useAppStore.getState().threads.t2?.status).toBe("working");
  });

  it("takes a citation from the chat as a block and sends it as a quote", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    useComposerDraft.getState().insert("t1", { kind: "citation", text: "use a map" });
    act(() => {
      editorOf(box).commands.blur();
      box.focus();
      editorOf(box).commands.focus();
    });
    await waitFor(() => expect(editorOf(box).getJSON().content?.[0].type).toBe("citation"));

    act(() => {
      editorOf(box).commands.insertContent("why?");
    });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe("> use a map\n\nwhy?");
  });

  it("shows the chosen usage model group in the model picker", async () => {
    seed();
    const resetsAt = Date.now() + 60 * 60_000;
    const group = (id: string, label: string, usedPct: number) => ({
      harness: "antigravity" as const, id, label, usedPct, resetsAt, windowDurationMins: 300, checkedAt: Date.now(), pace: { kind: "unknown" as const },
    });
    useAppStore.setState((current) => ({
      settings: { usage_groups: { antigravity: "gemini-models" } },
      usage: [group("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour", 10), group("gemini-models-five_hour", "Gemini Models 5-hour", 40)],
      harnesses: [
        ...current.harnesses,
        {
          harness: "antigravity",
          name: "Antigravity",
          enabled: true,
          problem: null,
          models: [{ id: "gemini-pro", name: "Gemini Pro", efforts: [] }],
          efforts: [],
          permissions: ["read-only", "auto", "full-access"],
          capabilities: [],
          steering: "active",
          steeringInterruptsTools: false,
          steeringAcceptsAttachments: true,
          commands: [],
        },
      ],
    }));
    renderComposer();
    fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    expect(await screen.findByText("40% used")).toBeDefined();
    expect(screen.queryByText("10% used")).toBeNull();
  });

  it("opens the model picker with Ctrl+Shift+M", async () => {
    seed();
    const userAgent = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (X11; Linux x86_64)", configurable: true });
    const off = installKeybindings();
    try {
      renderComposer();
      expect(screen.queryByPlaceholderText("Search models")).toBeNull();
      fireEvent.keyDown(window, { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true });
      expect(await screen.findByPlaceholderText("Search models")).toBeTruthy();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByPlaceholderText("Search models")).toBeNull());
    } finally {
      off();
      Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
    }
  });

  it("updates welcome effort choices for DeepSeek and keeps the model picker open", async () => {
    seed();
    useAppStore.setState((current) => ({
      harnesses: [{
        ...current.harnesses[0]!, harness: "opencode", name: "OpenCode",
        models: [
          { id: "plain", name: "Plain", efforts: [] },
          { id: "opencode/deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash 1214 Free", efforts: ["low", "high", "max"] },
        ],
        efforts: ["low", "medium", "high", "xhigh", "max"],
      }],
    }));
    render(<Composer threadId={null} />);
    fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    // Agent default names no model, so no thinking levels are offered until one is picked.
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(await screen.findByRole("option", { name: "DeepSeek V4.1 Flash 1214 Free" }));
    expect(screen.getByPlaceholderText("Search models")).toBeTruthy();
    for (const name of ["Low", "High", "Max"]) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Medium" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Extra high" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Max" }));
    expect(screen.getByRole("button", { name: "Model: DeepSeek V4.1 Flash 1214 Free, Max thinking" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "Plain" }));
    expect(screen.getByRole("slider").closest("[data-slot=slider]")?.hasAttribute("data-disabled")).toBe(true);
  });

  it("sends formatting as markdown", async () => {
    seed();
    renderComposer();
    const box = screen.getByLabelText("Message the agent");
    act(() => {
      editorOf(box).chain().clearContent().insertContent("<p>make it <strong>bold</strong></p>").run();
    });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage.mock.calls[0][0].text).toBe("make it **bold**");
  });

  it("holds a cross-harness switch until a message is sent, and restores it if sending fails", async () => {
    seed();
    useAppStore.setState((current) => ({
      harnesses: [
        ...current.harnesses,
        {
          harness: "codex",
          name: "Codex",
          enabled: true,
          problem: null,
          models: [{ id: "gpt", name: "GPT", efforts: ["medium", "high"] }],
          efforts: ["medium", "high"],
          permissions: ["read-only", "auto"],
          capabilities: [],
          steering: "followUp",
          steeringInterruptsTools: false,
          steeringAcceptsAttachments: true,
          commands: [],
        },
      ],
    }));
    renderComposer();

    // Open the model picker and pick a model from Codex: staged locally, no host handoff yet.
    fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    fireEvent.click(await screen.findByRole("option", { name: "GPT" }));
    expect(setThreadHarness).not.toHaveBeenCalled();
    expect(screen.getByText(/Next message hands off to/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Model: GPT" })).toBeTruthy();

    // Sending carries the staged handoff on `message.send` and clears the banner.
    let refuse: (error: Error) => void = () => undefined;
    sendMessage.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));

    const box = screen.getByLabelText("Message the agent");
    type(box, "take over");
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage).toHaveBeenCalledWith({
      threadId: "t1",
      text: "take over",
      attachments: [],
      steer: false,
      handoff: { harness: "codex", model: "gpt", effort: null },
    });
    expect(setThreadHarness).not.toHaveBeenCalled();
    expect(screen.queryByText(/Next message hands off to/)).toBeNull();

    // If the host refuses the send, both the text and the staged handoff come back.
    await act(async () => refuse(new Error("offline")));
    expect(screen.getByText(/Next message hands off to/)).toBeTruthy();
    expect(editorOf(box).getText({ blockSeparator: "\n" })).toBe("take over");

    // Cancelling dismisses the staged handoff with no host call.
    fireEvent.click(screen.getByRole("button", { name: "Cancel handoff" }));
    expect(screen.queryByText(/Next message hands off to/)).toBeNull();
    expect(screen.getByRole("button", { name: /^Model: Opus/ })).toBeTruthy();
    expect(setThreadHarness).not.toHaveBeenCalled();
  });

  it("inserts a newline on bare Enter when enterNewline is enabled (mobile), while Mod+Enter still sends", () => {
    expect(
      resolveKeyIntent({
        key: "Enter",
        shiftKey: false,
        modKey: false,
        working: false,
        composing: false,
        menu: false,
        enterNewline: true,
      }),
    ).toBe("newline");

    expect(
      resolveKeyIntent({
        key: "Enter",
        shiftKey: false,
        modKey: true,
        working: false,
        composing: false,
        menu: false,
        enterNewline: true,
      }),
    ).toBe("send");

    expect(
      resolveKeyIntent({
        key: "Enter",
        shiftKey: false,
        modKey: true,
        working: true,
        followUp: "queue",
        composing: false,
        menu: false,
        enterNewline: true,
      }),
    ).toBe("queue");

    expect(
      resolveKeyIntent({
        key: "Enter",
        shiftKey: false,
        modKey: false,
        working: false,
        composing: false,
        menu: true,
        enterNewline: true,
      }),
    ).toBe("menu");
  });

  it("lets Ctrl+Tab / Mod+Tab pass through when a mention or slash menu is open", () => {
    expect(
      resolveKeyIntent({
        key: "Tab",
        shiftKey: false,
        modKey: true,
        working: false,
        composing: false,
        menu: true,
      }),
    ).toBe("none");
    expect(
      resolveKeyIntent({
        key: "Tab",
        shiftKey: false,
        modKey: false,
        working: false,
        composing: false,
        menu: true,
      }),
    ).toBe("menu");
  });

  it("guides users to set up an agent when starting a chat with no ready harness", () => {
    const openHarnesses = vi.fn();
    const off = registerCommand({ id: "settings.harnesses", title: "Manage coding agents", run: openHarnesses });
    useAppStore.setState({
      harnesses: [
        {
          harness: "claude",
          name: "Claude Code",
          enabled: true,
          problem: "Not signed in",
          models: [],
          efforts: [],
          permissions: [],
          capabilities: [],
          steering: "active",
          steeringInterruptsTools: false,
          steeringAcceptsAttachments: true,
          commands: [],
        },
      ],
    });
    render(<Composer threadId={null} />);
    expect(screen.getByText(/No coding agent is ready yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Set up agents" }));
    expect(openHarnesses).toHaveBeenCalledTimes(1);
    off();
  });

  it("offers Continue fresh ahead of an agent suggestion when a large session's cache has expired", async () => {
    useAppStore.setState({
      threads: {
        "cold-1": {
          id: "cold-1",
          projectId: "p1",
          cwd: "/work/one",
          title: "Large session",
          harness: "claude",
          model: "claude-opus",
          effort: "high",
          permission: "auto",
          status: "idle",
          statusReason: null,
          createdAt: 1,
          lastActivity: 2,
          lastVisitedAt: null,
          snoozedUntil: null,
          pinnedAt: null,
          closedAt: null,
          parentId: null,
          side: false,
          worktree: null,
          tokens: 85_000,
          costUsd: null,
          context: { used: 85_000, size: 200_000 },
          position: null,
          native: false,
        },
      },
      details: {
        "cold-1": {
          entries: [],
          entryTimestamps: [],
          entryOrigins: [],
          state: {
            plan: [],
            commands: [],
            config: [],
            modes: [],
            mode: null,
            cacheUsage: {
              turns: 4,
              input_tokens: 85_000,
              cached_read_tokens: 0,
              cached_write_tokens: 0,
              output_tokens: 1_000,
              last_input_tokens: 85_000,
              last_cached_read_tokens: 0,
              last_cached_write_tokens: 0,
            },
            pending: [],
            queued: [],
            turnStartedAt: null,
            cacheExpired: true,
            coldPivot: true,
            checkpoints: [],
            turns: [],
            configErrors: [],
            attachedGithub: [],
            linkedSessions: [],
          },
        },
      },
    });
    callForSession.mockImplementation((method: unknown) => Promise.resolve(method === "intelligence.nudge"
      ? { kind: "cache", text: "Switch agents", harness: "codex", model: "gpt" }
      : null));
    render(<Composer threadId="cold-1" />);
    await waitFor(() => expect(callForSession).toHaveBeenCalled());
    expect(screen.getByText(/Prompt cache expired \(~85k tokens\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue fresh" })).toBeTruthy();
    expect(screen.queryByText("Switch agents")).toBeNull();
    callForSession.mockImplementation(() => Promise.resolve(null));
  });

  it("keeps the default project while a new session is composed when another session becomes recent", () => {
    seed();
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    const environments = {
      here: {
        id: "here", name: "This computer", url: "", address: null, isLocal: true, status: "open" as const, welcome: null,
        projects: [...useAppStore.getState().projects, p2],
        threads: { t1: summary({ id: "t1", projectId: "p1", lastActivity: 10 }) },
        harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
      },
    };
    useAppStore.setState({
      environments,
      primaryHostId: "here",
      projects: environments.here.projects,
      threads: environments.here.threads,
      threadHosts: { t1: "here" },
    });
    render(<Composer threadId={null} />);
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();

    // Another device starts or updates a session in the other project while this message is being written.
    act(() => {
      useAppStore.getState().applyEnvironmentEvent("here", {
        type: "thread",
        seq: 1,
        thread: summary({ id: "t2", projectId: "p2", cwd: "/work/two", lastActivity: 20 }),
      });
    });
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project: Two" })).toBeNull();
  });

  it("keeps the default project and device when a peer connects and becomes primary", () => {
    seed();
    const p1 = useAppStore.getState().projects[0]!;
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    useAppStore.setState({
      environments: {
        "host-1": {
          id: "host-1", name: "First", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p1], threads: { t1: summary({ id: "t1", projectId: "p1", lastActivity: 10 }) },
          harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
      },
      primaryHostId: "host-1",
      projects: [p1],
      threads: { t1: summary({ id: "t1", projectId: "p1", lastActivity: 10 }) },
      threadHosts: { t1: "host-1" },
    });
    render(<Composer threadId={null} />);
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();

    // Another device comes online with its own project and takes over as the primary host.
    act(() => {
      useAppStore.setState({
        environments: {
          ...useAppStore.getState().environments,
          "host-2": {
            id: "host-2", name: "Second", url: "", address: null, isLocal: false, status: "open", welcome: null,
            projects: [p2], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
          },
        },
        primaryHostId: "host-2",
        projects: [p1, p2],
        threadHosts: { ...useAppStore.getState().threadHosts, p2: "host-2" },
      });
    });
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Device: First/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project: Two" })).toBeNull();
  });

  it("keeps the project and draft while composing when a peer connects and updates session activity", () => {
    seed();
    const p1 = useAppStore.getState().projects[0]!;
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    const p3 = { id: "p3", name: "Three", path: "/work/three", branch: null, remote: null, trusted: true, addedAt: 3 };
    useAppStore.setState({
      environments: {
        "host-1": {
          id: "host-1", name: "First", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p1, p2], threads: { t1: summary({ id: "t1", projectId: "p1", lastActivity: 10 }) },
          harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
      },
      primaryHostId: "host-1",
      projects: [p1, p2],
      threads: { t1: summary({ id: "t1", projectId: "p1", lastActivity: 10 }) },
      threadHosts: { t1: "host-1" },
    });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "draft in progress");
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();

    act(() => {
      useAppStore.setState({
        environments: {
          ...useAppStore.getState().environments,
          "host-2": {
            id: "host-2", name: "Second", url: "", address: null, isLocal: false, status: "open", welcome: null,
            projects: [p3], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
          },
        },
        primaryHostId: "host-2",
        projects: [p1, p2, p3],
        projectHosts: { ...useAppStore.getState().projectHosts, p2: "host-1", p3: "host-2" },
        threadHosts: { ...useAppStore.getState().threadHosts, t2: "host-1" },
      });
      useAppStore.getState().applyEnvironmentEvent("host-1", {
        type: "thread",
        seq: 1,
        thread: summary({ id: "t2", projectId: "p2", cwd: "/work/two", lastActivity: 100 }),
      });
    });
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project: Two" })).toBeNull();
    expect(screen.getByRole("button", { name: "Device: First" })).toBeTruthy();
    expect(editorOf(box).getText()).toBe("draft in progress");
  });

  it("falls back to another connected device when the automatically selected device disconnects", () => {
    seed();
    const p1 = useAppStore.getState().projects[0]!;
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    useAppStore.setState({
      environments: {
        "host-1": {
          id: "host-1", name: "First", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p1], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
        "host-2": {
          id: "host-2", name: "Second", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p2], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
      },
      primaryHostId: "host-1",
      projects: [p1, p2],
      projectHosts: { p1: "host-1", p2: "host-2" },
      threads: {},
      threadHosts: {},
    });
    render(<Composer threadId={null} />);
    expect(screen.getByRole("button", { name: "Device: First" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Project: One" })).toBeTruthy();

    act(() => {
      useAppStore.getState().removeEnvironment("host-1");
    });
    expect(screen.getByRole("button", { name: "Device: Second" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Project: Two" })).toBeTruthy();
    expect(screen.queryByText("Device unavailable")).toBeNull();
  });

  it("keeps an explicitly picked device when it disconnects", () => {
    seed();
    const p1 = useAppStore.getState().projects[0]!;
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    useAppStore.setState({
      environments: {
        "host-1": {
          id: "host-1", name: "First", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p1], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
        "host-2": {
          id: "host-2", name: "Second", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p2], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
      },
      primaryHostId: "host-1",
      projects: [p1, p2],
      projectHosts: { p1: "host-1", p2: "host-2" },
      threads: {},
      threadHosts: {},
    });
    render(<Composer threadId={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Device: First" }));
    fireEvent.click(screen.getByRole("option", { name: /Second/ }));
    expect(useNewSessionTarget.getState().explicitHost).toBe(true);

    act(() => {
      useAppStore.getState().removeEnvironment("host-2");
    });
    expect(useNewSessionTarget.getState().hostId).toBe("host-2");
    expect(screen.getByText("Device unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Device: First" })).toBeNull();
  });

  it("keeps the selected device pinned while a new session holds uploaded attachments", async () => {
    seed();
    const p1 = useAppStore.getState().projects[0]!;
    const p2 = { id: "p2", name: "Two", path: "/work/two", branch: null, remote: null, trusted: true, addedAt: 2 };
    useAppStore.setState({
      environments: {
        "host-1": {
          id: "host-1", name: "First", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p1], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
        "host-2": {
          id: "host-2", name: "Second", url: "", address: null, isLocal: false, status: "open", welcome: null,
          projects: [p2], threads: {}, harnesses: useAppStore.getState().harnesses, usage: [], settings: null, peers: [],
        },
      },
      primaryHostId: "host-1",
      projects: [p1, p2],
      projectHosts: { p1: "host-1", p2: "host-2" },
      threads: {},
      threadHosts: {},
    });
    uploadAttachment.mockResolvedValue({ id: "a1", name: "notes.txt", mime: "text/plain", bytes: 1 });
    const { container } = render(<Composer threadId={null} />);
    expect(screen.getByRole("button", { name: "Device: First" })).toBeTruthy();

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
    });
    await screen.findByText("notes.txt");
    await waitFor(() => expect(screen.queryByText(/Uploading/)).toBeNull());
    expect(useNewSessionTarget.getState().attachmentHostId).toBe("host-1");

    act(() => {
      useAppStore.getState().removeEnvironment("host-1");
    });
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");
    expect(screen.getByText("Device unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Device: Second" })).toBeNull();
    expect(screen.getByText("notes.txt")).toBeTruthy();
  });

  it("clears picked chip choices after a session is created", async () => {
    seed();
    createThread.mockResolvedValue({ id: "t2" });
    useNewSessionTarget.getState().pick({ model: "opus", permission: "full-access" }, null);
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");

    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(useNewSessionTarget.getState().picked).toEqual({});
  });

  it("sends the Settings default agent and model when a new session is created", async () => {
    seed();
    useAppStore.setState({ settings: { harness: "claude", new_session: { model: "opus", effort: null, permission_mode: null } } });
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");

    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(createThread.mock.calls[0][0]).toMatchObject({ harness: "claude", model: "opus" });
    useAppStore.setState({ settings: null });
  });

  it("sends no model when the Settings default is Agent default", async () => {
    seed();
    useAppStore.setState({ settings: { harness: "claude", new_session: { model: null, effort: null, permission_mode: null } } });
    createThread.mockResolvedValue({ id: "t2" });
    render(<Composer threadId={null} />);
    const box = screen.getByLabelText("First message");
    type(box, "build it");

    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(createThread.mock.calls[0][0]).toMatchObject({ harness: "claude", model: null });
    useAppStore.setState({ settings: null });
  });

  it("falls back to an available model when the picked model leaves the catalog", () => {
    seed();
    useNewSessionTarget.getState().pick({ harness: "claude", model: "opus" }, null);
    // The host refreshes its catalog: opus is gone, sonnet remains.
    useAppStore.setState({
      harnesses: [
        {
          harness: "claude",
          name: "Claude Code",
          enabled: true,
          problem: null,
          models: [{ id: "sonnet", name: "Sonnet", efforts: ["low", "high"] }],
          efforts: ["low", "high"],
          permissions: ["read-only", "auto", "full-access"],
          capabilities: [],
          steering: "active",
          steeringInterruptsTools: false,
          steeringAcceptsAttachments: true,
          commands: [],
        },
      ],
    });
    render(<Composer threadId={null} />);
    // The model chip should show Sonnet (the first available), not the removed Opus.
    expect(screen.queryByText("Opus")).toBeNull();
    expect(screen.getByText("Sonnet")).toBeTruthy();
  });

  it("shows checkpoint readiness instead of 'opens when back' when the session's desktop is unreachable", () => {
    seed();
    // The thread's owning host is not among the connected environments: a desktop this client is not connected to.
    useAppStore.setState((current) => ({
      ...current,
      environments: {},
      threadHosts: { t1: "remote-host" },
      remoteHosts: { "remote-host": { name: "Office desktop", away: "offline" } },
      primaryHostId: null,
    }));
    checkpointValue = null;
    renderComposer();
    expect(screen.getByText(/No checkpoint cached here yet/)).toBeTruthy();
    expect(screen.queryByText(/opens when it is back/)).toBeNull();
  });

  it("names the cached checkpoint time in the offline notice when one is available", () => {
    seed();
    useAppStore.setState((current) => ({
      ...current,
      environments: {},
      threadHosts: { t1: "remote-host" },
      remoteHosts: { "remote-host": { name: "Office desktop", away: "offline" } },
      primaryHostId: null,
    }));
    checkpointValue = 1_700_000_000_000;
    renderComposer();
    expect(screen.getByText(/Checkpoint from/)).toBeTruthy();
    expect(screen.getByText(/Choose a device below to continue/)).toBeTruthy();
    expect(screen.queryByText(/opens when it is back/)).toBeNull();
  });

  it("renders the device chip as an interactive dropdown for an existing session", () => {
    seed();
    useAppStore.setState((current) => ({
      ...current,
      environments: {
        local: {
          id: "local",
          name: "This computer",
          url: "",
          address: null,
          isLocal: true,
          status: "open",
          welcome: null,
          projects: [],
          threads: {},
          harnesses: [],
          usage: [],
          settings: null,
          peers: [],
        },
        desktop: {
          id: "desktop",
          name: "Office desktop",
          url: "",
          address: "100.x.y.z",
          isLocal: false,
          status: "open",
          welcome: null,
          projects: [],
          threads: {},
          harnesses: [],
          usage: [],
          settings: null,
          peers: [],
        },
      },
      threadHosts: { t1: "local" },
      primaryHostId: "local",
    }));
    renderComposer();
    // The chip is a button (not a static badge) and opens a dropdown.
    const chip = screen.getByRole("button", { name: "Device: This computer" });
    expect(chip).toBeTruthy();
    fireEvent.click(chip);
    expect(screen.getByText("Continue on device")).toBeTruthy();
    expect(screen.getByRole("option", { name: /Office desktop/ })).toBeTruthy();
  });

  describe("a signed-out agent", () => {
    const signOut = (harness: Harness) =>
      useAppStore.setState((current) => ({
        harnesses: current.harnesses.map((info) => (info.harness === harness ? { ...info, signedOut: true } : info)),
      }));
    const addHarness = (harness: Harness, name: string, signedOut = false) =>
      useAppStore.setState((current) => ({
        harnesses: [
          ...current.harnesses.filter((info) => info.harness !== harness),
          { ...current.harnesses[0]!, harness, name, signedOut, models: [{ id: "m1", name: "Model One", efforts: [] }] },
        ],
      }));
    /** A connected, open desktop owning t1: without one the composer counts the host unreachable and no button state means anything. */
    const connect = () => {
      const { projects, harnesses, threads } = useAppStore.getState();
      useAppStore.setState({
        environments: {
          h: { id: "h", name: "here", url: "", address: null, isLocal: true, status: "open", welcome: null, projects, threads, harnesses, usage: [], settings: null, peers: [] },
        },
        threadHosts: { t1: "h" },
        primaryHostId: "h",
      });
    };

    it("says the agent is signed out, blocks sending and keeps the draft, but still stops the turn", () => {
      seed({ status: "working" });
      signOut("claude");
      connect();
      renderComposer();
      expect(screen.getByText(/is signed out\. Sign in to send messages\./)).toBeTruthy();
      const box = screen.getByLabelText("Message the agent");
      type(box, "held back");
      expect((screen.getByLabelText("Steer message") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.keyDown(box, { key: "Enter" });
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(editorOf(box).getText()).toBe("held back");
      fireEvent.keyDown(box, { key: "Escape" });
      expect(interruptThread).toHaveBeenCalledWith("t1");
    });

    it("keeps the composer as a normal message box even when a single-choice question is pending", async () => {
      seed();
      const pending: ThreadState["pending"] = [{
        id: "q", kind: "question", title: "Colour?", fields: [{
          title: "Colour?", field: "colour", kind: "Choice",
          options: [{ label: "Red", value: "red", description: null }],
          note: { field: "comment", value: "None of the above" },
        }],
      }];
      useAppStore.setState({ details: { t1: { entries: [], state: { ...state(), pending } } } });
      connect();
      renderComposer();
      const box = screen.getByLabelText("Message the agent");
      expect(box.getAttribute("data-placeholder") ?? "").not.toContain("Or type your own answer");
      type(box, "skip this");
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      expect(respondQuestion).not.toHaveBeenCalled();
      expect(useAppStore.getState().details.t1?.state?.pending).toEqual([]);
      expect(useResolvedRequests.getState().byThread.t1).toEqual([
        expect.objectContaining({ id: "q", kind: "question", title: "Colour?", outcome: "declined", detail: null }),
      ]);
    });

    it("blocks a staged handoff to a signed-out agent", () => {
      seed();
      addHarness("codex", "Codex", true);
      useComposerDraft.setState({ pending: {}, handoff: { t1: { harness: "codex", model: "m1", effort: null } } });
      renderComposer();
      expect(screen.getByText(/is signed out\. Sign in to send messages\./)).toBeTruthy();
      const box = screen.getByLabelText("Message the agent");
      type(box, "take over");
      fireEvent.keyDown(box, { key: "Enter" });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(editorOf(box).getText()).toBe("take over");
    });

    it("offers sign-in instead of starting a new session, and coming back to the window rechecks it", async () => {
      seed();
      signOut("claude");
      connect();
      render(<Composer threadId={null} />);
      expect(screen.getByText(/is signed out\. Sign in to send messages\./)).toBeTruthy();
      const box = screen.getByLabelText("First message");
      type(box, "build it");
      expect((screen.getByLabelText("Start the session") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.keyDown(box, { key: "Enter" });
      expect(createThread).not.toHaveBeenCalled();
      expect(editorOf(box).getText()).toBe("build it");
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
      // Once for showing a signed-out agent, and again for coming back to the window.
      expect(doctorCall.mock.calls).toEqual([["harness.doctor", {}, "h"]]);
      fireEvent.focus(window);
      expect(doctorCall).toHaveBeenCalledTimes(2);
    });

    it("opens the sign-in terminal from the notice and keeps it mounted once the agent is signed in", () => {
      seed();
      signOut("claude");
      renderComposer();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Claude Code" }));
      expect(screen.getByTestId("harness-terminal")).toBeTruthy();
      act(() =>
        useAppStore.setState((current) => ({
          harnesses: current.harnesses.map((info) => ({ ...info, signedOut: false })),
        })),
      );
      expect(screen.queryByText(/is signed out/)).toBeNull();
      expect(screen.getByTestId("harness-terminal")).toBeTruthy();
    });

    it("never offers a signed-out agent as a switch", async () => {
      seed();
      callForSession.mockImplementation((method: unknown) => Promise.resolve(method === "intelligence.nudge"
        ? { kind: "limit", text: "Claude Code has 8% of its 5-hour limit left. Codex has 70%.", harness: "codex", model: "m1" }
        : null));
      // The same nudge offers the switch while Codex is signed in…
      addHarness("codex", "Codex");
      const first = renderComposer();
      fireEvent.click(await screen.findByRole("button", { name: "Switch to Codex" }));
      expect(useComposerDraft.getState().handoff.t1?.harness).toBe("codex");
      first.unmount();
      useComposerDraft.setState({ pending: {}, handoff: {} });
      // …and offers nothing once Codex is signed out.
      addHarness("codex", "Codex", true);
      renderComposer();
      await waitFor(() => expect(callForSession).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Switch to Codex" })).toBeNull();
      expect(screen.queryByText(/Codex has 70%/)).toBeNull();
      expect(useComposerDraft.getState().handoff.t1).toBeUndefined();
      callForSession.mockImplementation(() => Promise.resolve(null));
    });

    it("lists no signed-out agent among a limited session's ways to continue", async () => {
      seed({ status: "limited", statusReason: "Out of usage" });
      addHarness("codex", "Codex", true);
      addHarness("antigravity", "Antigravity");
      renderComposer();
      fireEvent.pointerDown(screen.getByRole("button", { name: "More ways to continue" }), { button: 0, pointerType: "mouse" });
      expect(await screen.findByRole("menuitem", { name: /Antigravity/ })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: /Codex/ })).toBeNull();
    });
  });
});

describe("the Hex annotations button", () => {
  const NAME = "Send Hex annotations to this session";

  /** Session t1 on host h, which has Hex unless told otherwise, with another session beside it. */
  function seedHex({ capabilities = ["hex-annotate"], holder = null as string | null, parentId = null as string | null } = {}) {
    seed({ parentId });
    const { projects, harnesses } = useAppStore.getState();
    const threads = { ...useAppStore.getState().threads, t2: summary({ id: "t2", title: "Fix the login page" }) };
    const welcome = { host: { capabilities, machine: null } } as never;
    useAppStore.setState({
      threads,
      environments: { h: { id: "h", name: "here", url: "", address: null, isLocal: true, status: "open", welcome, projects, threads, harnesses, usage: [], settings: { hex_session: holder }, peers: [] } },
      threadHosts: { t1: "h", t2: "h" },
      primaryHostId: "h",
    });
  }

  /** The setting as the host reports it, after a write from anywhere. */
  const hostSays = (holder: string | null) =>
    act(() => useAppStore.getState().applyEnvironmentEvent("h", { type: "settings", settings: { hex_session: holder } }));

  const tooltipOf = async (button: HTMLElement) => {
    fireEvent.focus(button);
    return (await screen.findByRole("tooltip")).textContent;
  };

  beforeEach(() => setSettings.mockClear());

  it("is hidden where the host has no Hex", () => {
    seedHex({ capabilities: [] });
    renderComposer();
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
  });

  it("is hidden while the session's host is offline", () => {
    seedHex();
    const { environments } = useAppStore.getState();
    useAppStore.setState({ environments: { h: { ...environments.h!, status: "offline" } } });
    renderComposer();
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
  });

  it("is hidden in the new-session box", () => {
    seedHex();
    render(<Composer threadId={null} />);
    expect(screen.getByRole("button", { name: "Attach files" })).toBeDefined();
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
  });

  it("is hidden for a closed session", () => {
    seedHex();
    act(() => useAppStore.setState((s) => ({ threads: { ...s.threads, t1: { ...s.threads.t1!, closedAt: 1 } } })));
    renderComposer();
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
  });

  it("is hidden for a subagent", () => {
    seedHex({ parentId: "t2" });
    renderComposer();
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
  });

  it("turns on for this session on its own host, then off", async () => {
    seedHex();
    renderComposer();
    const button = screen.getByRole("button", { name: NAME });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(await tooltipOf(button)).toContain("Automatically send Hex annotations to this session");

    fireEvent.click(button);
    expect(setSettings).toHaveBeenLastCalledWith("hex_session", "t1", "h");
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    expect(setSettings).toHaveBeenLastCalledWith("hex_session", null, "h");
    expect(button.getAttribute("aria-pressed")).toBe("false");
  });

  it("follows the host's settings, naming the session that took it", async () => {
    seedHex();
    renderComposer();
    const button = screen.getByRole("button", { name: NAME });
    hostSays("t1");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(await tooltipOf(button)).toContain("Hex annotations are sent to this session. Click to stop");

    hostSays("t2");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("tooltip").textContent).toContain('Hex annotations go to "Fix the login page". Click to send them here instead');

    // A session this client has never heard of has no title to give.
    hostSays("gone");
    expect(screen.getByRole("tooltip").textContent).toContain("Automatically send Hex annotations to this session");
  });
});
