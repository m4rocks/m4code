import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { PendingRequest } from "@/protocol/PendingRequest";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ToolCall } from "@/protocol/ToolCall";
import { useComposerDraft } from "@/composer/composerDraft";

import { PendingRequestCard } from "../dock/PendingRequests";
import { QueueDock } from "../dock/QueueDock";
import { ToolCard } from "./ToolCard";
import { ThoughtBlock } from "./ThoughtBlock";

/**
 * The rows whose behavior is a click: a thought opens onto its markdown, a tool card shows what it cost and where it
 * worked, the queue tray sends or drops a waiting message, and a question card answers without the composer.
 */

const host = vi.hoisted(() => ({
  removeQueued: vi.fn(() => Promise.resolve(null)),
  downloadAttachment: vi.fn((_threadId: string, id: string) =>
    Promise.resolve({
      attachment: { id, name: "shot.png", mime: "image/png", bytes: 3 },
      blob: new Blob(["png"], { type: "image/png" }),
    }),
  ),
  sendMessage: vi.fn(() => Promise.resolve({ queued: false })),
  respondApproval: vi.fn(() => Promise.resolve(null)),
  respondQuestion: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      removeQueued: host.removeQueued,
      downloadAttachment: host.downloadAttachment,
      sendMessage: host.sendMessage,
      respondApproval: host.respondApproval,
      respondQuestion: host.respondQuestion,
    },
  };
});

function call(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "call-1",
    title: "Read /work/app/src/tokenizer.rs",
    kind: "read",
    status: "Done",
    content: [],
    locations: [["/work/app/src/tokenizer.rs", 12]],
    subagent: null,
    details: {
      command: null,
      stdout: "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight",
      stderr: null,
      output: null,
      elapsed_ms: 2_400,
      exit_code: null,
      terminal_running: false,
      end_line: 18,
      server: null,
      request: null,
      response: null,
    },
    ...overrides,
  };
}

beforeEach(() => {
  for (const fn of Object.values(host)) fn.mockClear();
});
afterEach(cleanup);

describe("ThoughtBlock", () => {
  it("shows the preview while closed and the whole thought once opened", () => {
    const { rerender } = render(
      <ThoughtBlock text={"Checking the path\n\nMore detail"} open={false} streaming={false} onToggle={() => undefined} />,
    );
    expect(screen.getByText("Thought")).toBeTruthy();
    expect(screen.getByText("Checking the path")).toBeTruthy();
    expect(screen.queryByText("More detail")).toBeNull();

    rerender(
      <ThoughtBlock text={"Checking the path\n\nMore detail"} open streaming={false} onToggle={() => undefined} />,
    );
    expect(screen.getByText("More detail")).toBeTruthy();
    expect(screen.queryByText("Checking the path", { selector: "span" })).toBeNull();
  });

  it("says it is still thinking while it streams", () => {
    render(<ThoughtBlock text="hmm" open={false} streaming onToggle={() => undefined} />);
    // The running trace line is the one that shimmers.
    expect(screen.getByText("Thinking").closest("[data-slot=trace-line]")?.getAttribute("data-status")).toBe("running");
  });
});

describe("ToolCard", () => {
  it("names the file, its line range and what the call cost", () => {
    render(<ToolCard call={call()} open={false} full={false} cwd="/work/app" onToggle={() => undefined} />);
    expect(screen.getByText("Read src/tokenizer.rs")).toBeTruthy();
    expect(screen.getByText("src/tokenizer.rs:L12-L18")).toBeTruthy();
    expect(screen.getByText("2s")).toBeTruthy();
  });

  it("marks a failure and its exit code", () => {
    render(
      <ToolCard
        call={call({
          title: "cargo test",
          kind: "execute",
          status: "Failed",
          locations: [],
          details: { ...call().details!, exit_code: 101, stdout: null, stderr: "boom" },
        })}
        open={false}
        full={false}
        cwd="/work/app"
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByText("cargo test").closest("[data-slot=trace-line]")?.getAttribute("data-status")).toBe("error");
    expect(screen.getByText("Exit 101")).toBeTruthy();
  });

  it("folds a long output to its last six lines until Ctrl+O", () => {
    const { rerender } = render(
      <ToolCard call={call()} open full={false} cwd="/work/app" onToggle={() => undefined} />,
    );
    // The end of a command's output is what a reader wants, so the fold keeps the tail and says how many it hid.
    expect(screen.getByText("… 2 more lines")).toBeTruthy();
    expect(screen.queryByText("one")).toBeNull();
    expect(screen.getByText("seven")).toBeTruthy();

    rerender(<ToolCard call={call()} open full cwd="/work/app" onToggle={() => undefined} />);
    expect(screen.getByText("one")).toBeTruthy();
    expect(screen.queryByText(/more lines/)).toBeNull();
  });

  it("is not expandable when there is nothing to open", () => {
    render(
      <ToolCard
        call={call({ title: "Read a.ts", details: undefined })}
        open={false}
        full={false}
        cwd="/work/app"
        onToggle={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: /Read a\.ts/ })).toBeNull();
  });
});

describe("QueueDock", () => {
  const queued: QueuedMessage[] = [
    { id: "q1", text: "Also rename it", attachments: [], createdAt: 1 },
    { id: "q2", text: "And the tests", attachments: [], createdAt: 2 },
  ];

  it("folds the queue into a chip that opens the tray", () => {
    render(<QueueDock threadId="t1" queued={queued} />);
    expect(screen.getByText("2 queued")).toBeTruthy();
    expect(screen.getByText("Queued for after this turn")).toBeTruthy();
    expect(screen.getByText("Also rename it")).toBeTruthy();

    fireEvent.click(screen.getByText("2 queued"));
    expect(screen.queryByText("Also rename it")).toBeNull();
  });

  it("sends a waiting message into the turn now", async () => {
    render(<QueueDock threadId="t1" queued={queued} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Send the queued message now" })[0]);
    await waitFor(() =>
      expect(host.sendMessage).toHaveBeenCalledWith({
        threadId: "t1",
        text: "Also rename it",
        attachments: [],
        steer: true,
      }),
    );
    await waitFor(() => expect(host.removeQueued).toHaveBeenCalledWith("t1", "q1"));
  });

  it("drops a waiting message", async () => {
    render(<QueueDock threadId="t1" queued={queued} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove the queued message" })[1]);
    await waitFor(() => expect(host.removeQueued).toHaveBeenCalledWith("t1", "q2"));
  });

  it("moves a waiting message and its image into the composer to edit", async () => {
    URL.createObjectURL = vi.fn(() => "blob:shot");
    render(<QueueDock threadId="t1" queued={[{ id: "q3", text: "Look at this", attachments: ["a1"], createdAt: 3 }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit the queued message" }));
    await waitFor(() => expect(host.removeQueued).toHaveBeenCalledWith("t1", "q3"));
    expect(host.downloadAttachment).toHaveBeenCalledWith("t1", "a1");
    expect(useComposerDraft.getState().take("t1")).toEqual([
      { kind: "text", text: "Look at this" },
      {
        kind: "files",
        files: [{ attachment: { id: "a1", name: "shot.png", mime: "image/png", bytes: 3 }, preview: "blob:shot" }],
      },
    ]);
  });

  it("has nothing to show for an empty queue", () => {
    const { container } = render(<QueueDock threadId="t1" queued={[]} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("PendingRequestCard", () => {
  const approval: PendingRequest = {
    kind: "permission",
    id: "p1",
    title: "Run the test suite?",
    tool: null,
    options: [
      { id: "allow", name: "Allow once", kind: "allow_once" },
      { id: "deny", name: "Reject", kind: "reject_once" },
    ],
  };

  it("numbers the options and answers on click", async () => {
    render(<PendingRequestCard threadId="t1" requests={[approval]} />);
    expect(screen.getByText("Run the test suite?")).toBeTruthy();
    expect(screen.getByText("1")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();

    fireEvent.click(screen.getByText("Allow once"));
    await waitFor(() => expect(host.respondApproval).toHaveBeenCalledWith("t1", "p1", "allow"));
  });

  it("counts the requests still behind this one", () => {
    render(
      <PendingRequestCard threadId="t1" requests={[approval, { ...approval, id: "p2" }, { ...approval, id: "p3" }]} />,
    );
    expect(screen.getByText("2 more requests")).toBeTruthy();
  });

  it("declines on Escape and picks on a digit", async () => {
    render(<PendingRequestCard threadId="t1" requests={[approval]} />);
    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() => expect(host.respondApproval).toHaveBeenCalledWith("t1", "p1", "deny"));

    host.respondApproval.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(host.respondApproval).toHaveBeenCalledWith("t1", "p1", null));
  });

  it("asks a form question with its own fields", async () => {
    render(
      <PendingRequestCard
        threadId="t1"
        requests={[
          {
            kind: "question",
            id: "q1",
            title: "Which file?",
            fields: [
              {
                title: "Target",
                field: "target",
                kind: "Choice",
                options: [{ value: "a", label: "src/a.ts", description: null }],
                note: null,
              },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByText("src/a.ts")).toBeTruthy();
    fireEvent.click(screen.getByText("src/a.ts"));
    fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
    await waitFor(() =>
      expect(host.respondQuestion).toHaveBeenCalledWith("t1", "q1", { target: "a" }),
    );
  });
});
