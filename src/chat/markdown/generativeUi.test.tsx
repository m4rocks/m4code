import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import replies from "../../../src-tauri/src/mcp/replies.md?raw";
import { useEditor } from "@/editor/editorStore";
import { useSelection } from "@/runtime/selection";

import { ChatMarkdown } from "./ChatMarkdown";
import { isGenerativeUiLanguage, parseGenerativeUiSpec } from "./generativeUi.logic";

const host = vi.hoisted(() => ({
  sendMessage: vi.fn(() => Promise.resolve({ queued: false })),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      sendMessage: host.sendMessage,
    },
  };
});

beforeEach(() => {
  host.sendMessage.mockClear();
  useSelection.setState({ threadId: "t1" });
});

afterEach(cleanup);

it("renders the agent prompt examples and sends the suggested follow-up", async () => {
  render(<ChatMarkdown text={replies} />);
  expect(screen.getByText("3 of 4 checks complete")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Explain failures" }));
  await waitFor(() => {
    expect(host.sendMessage).toHaveBeenCalledWith({
      threadId: "t1",
      text: "Explain the failed checks.",
      attachments: [],
      steer: false,
    });
  });
});

describe("parseGenerativeUiSpec", () => {
  it("recognises json-render and spec fences only", () => {
    expect(isGenerativeUiLanguage("json-render")).toBe(true);
    expect(isGenerativeUiLanguage("spec")).toBe(true);
    expect(isGenerativeUiLanguage("JSON-RENDER")).toBe(true);
    expect(isGenerativeUiLanguage("json")).toBe(false);
    expect(isGenerativeUiLanguage("tsx")).toBe(false);
  });

  it("parses a flat JSON spec", () => {
    const parsed = parseGenerativeUiSpec(
      JSON.stringify({
        root: "card",
        elements: {
          card: { type: "Card", props: { title: "Summary" }, children: ["body"] },
          body: { type: "Text", props: { text: "All checks passed." } },
        },
      }),
    );
    expect(parsed.kind).toBe("spec");
    if (parsed.kind === "spec") {
      expect(parsed.streaming).toBe(false);
      expect(parsed.spec.root).toBe("card");
      expect(parsed.spec.elements.body?.type).toBe("Text");
    }
  });

  it("normalises a nested tree spec", () => {
    const parsed = parseGenerativeUiSpec(
      JSON.stringify({
        type: "Card",
        props: { title: "Nested" },
        children: [{ type: "Text", props: { text: "Inside" } }],
      }),
    );
    expect(parsed.kind).toBe("spec");
    if (parsed.kind === "spec") {
      expect(parsed.spec.elements[parsed.spec.root]?.type).toBe("Card");
    }
  });

  it("compiles JSONL RFC 6902 patches progressively while streaming", () => {
    const partial = [
      '{"op":"add","path":"/root","value":"card"}',
      '{"op":"add","path":"/elements/card","value":{"type":"Card","props":{"title":"Live"},"children":["note"]}}',
      '{"op":"add","path":"/elements/note","value":{"type":"Text","props":{"text":"Halfway"}}',
    ].join("\n");
    const parsed = parseGenerativeUiSpec(partial);
    expect(parsed.kind).toBe("spec");
    if (parsed.kind === "spec") {
      expect(parsed.streaming).toBe(true);
      expect(parsed.spec.elements.card?.props.title).toBe("Live");
    }
  });

  it("treats incomplete JSON as streaming and non-spec JSON as invalid", () => {
    expect(parseGenerativeUiSpec('{"root":"card","elements":{"card":')).toEqual({ kind: "streaming" });
    expect(parseGenerativeUiSpec('{"hello":"world"}')).toEqual({ kind: "invalid" });
    expect(parseGenerativeUiSpec("not json at all")).toEqual({ kind: "invalid" });
  });
});

describe("ChatMarkdown generative UI", () => {
  it("renders a json-render fence as native shadcn components and runs m4code actions", async () => {
    const spec = {
      root: "card",
      state: { count: 0 },
      elements: {
        card: {
          type: "Card",
          props: { title: "Build Status", description: "Latest run" },
          children: ["row"],
        },
        row: {
          type: "Stack",
          props: { direction: "horizontal", gap: "sm" },
          children: ["badge", "sendBtn", "openBtn"],
        },
        badge: {
          type: "Badge",
          props: { text: "Passing", variant: "secondary" },
        },
        sendBtn: {
          type: "Button",
          props: { label: "Run again", variant: "primary" },
          on: { press: { action: "send_message", params: { text: "Please re-run tests" } } },
        },
        openBtn: {
          type: "Button",
          props: { label: "Open config", variant: "secondary" },
          on: { press: { action: "open_file", params: { path: "package.json" } } },
        },
      },
    };

    const markdown = `Here is the summary:\n\n\`\`\`json-render\n${JSON.stringify(spec)}\n\`\`\``;
    render(<ChatMarkdown text={markdown} />);

    expect(screen.getByText("Build Status")).toBeTruthy();
    expect(screen.getByText("Passing")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => {
      expect(host.sendMessage).toHaveBeenCalledWith({
        threadId: "t1",
        text: "Please re-run tests",
        attachments: [],
        steer: false,
      });
    });

    const openSpy = vi.spyOn(useEditor.getState(), "open").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Open config" }));
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalled();
    });
    openSpy.mockRestore();
  });

  it("keeps regular json fences and user-sent json-render fences as code blocks", () => {
    const payload = JSON.stringify({
      root: "note",
      elements: { note: { type: "Text", props: { text: "Should stay code" } } },
    });
    const { rerender } = render(<ChatMarkdown text={`\`\`\`json\n${payload}\n\`\`\``} />);
    expect(screen.getByText("json")).toBeTruthy();

    rerender(<ChatMarkdown sentIn="t1" text={`\`\`\`json-render\n${payload}\n\`\`\``} />);
    expect(screen.getByText("json-render")).toBeTruthy();
  });

  it("shows a streaming placeholder while incomplete JSON is arriving", () => {
    render(<ChatMarkdown text={'```json-render\n{"root":"card","elements":'} />);
    expect(screen.getByRole("status", { name: "Rendering UI" })).toBeTruthy();
  });

  it("normalises common LLM prop aliases (row/column, numeric gap, child text, onPress) cleanly", async () => {
    const spec = {
      root: "board",
      state: { progress: 68 },
      elements: {
        board: { type: "Stack", props: { direction: "column", gap: 4 }, children: ["row", "grid"] },
        row: { type: "Stack", props: { direction: "row", justify: "between" }, children: ["badge", "btn"] },
        badge: { type: "Badge", props: { variant: "success" }, children: ["badgeText"] },
        badgeText: { type: "Text", props: { text: "On track" } },
        btn: {
          type: "Button",
          props: { variant: "outline", onPress: { action: "open_file", params: { path: "package.json" } } },
          children: ["btnText"],
        },
        btnText: { type: "Text", props: { text: "Open package.json" } },
        grid: { type: "Grid", props: { columns: 3, gap: 3 }, children: ["metric"] },
        metric: { type: "Card", children: ["bar"] },
        bar: { type: "Progress", props: { value: { $bindState: "/progress" }, max: 100 } },
      },
    };
    render(<ChatMarkdown text={`\`\`\`json-render\n${JSON.stringify(spec)}\n\`\`\``} />);
    expect(screen.getByText("On track")).toBeTruthy();
    const openBtn = screen.getByRole("button", { name: "Open package.json" });
    const openSpy = vi.spyOn(useEditor.getState(), "open").mockImplementation(() => undefined);
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalled();
    });
    openSpy.mockRestore();
  });
});
