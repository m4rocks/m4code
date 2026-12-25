import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

import { ToolCard } from "./ToolCard";

let root: Root;
let box: HTMLElement;

beforeEach(() => {
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.restoreAllMocks();
  useAppStore.setState({ threadHosts: {}, environments: {} });
});

function call(data: string): ToolCall {
  return {
    id: "shot", title: "Read shot.png", kind: "read", status: "Done", locations: [], subagent: null,
    content: [{ Text: "one" }, { Image: { mime: "image/png", data } }],
  } as unknown as ToolCall;
}

async function show(data: string, open: boolean): Promise<void> {
  const client = new QueryClient();
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ToolCard call={call(data)} open={open} cwd={null} threadId="t1" onToggle={() => {}} />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
}

const picture = () => box.querySelector("img")?.getAttribute("src");

it("asks for a picture only once its step is open", async () => {
  const ask = vi.spyOn(api, "toolImage").mockResolvedValue("QUJD");
  await show("", false);
  expect(ask).not.toHaveBeenCalled();
  await show("", true);
  expect(ask).toHaveBeenCalledWith("t1", "shot", 1);
  expect(picture()).toBe("data:image/png;base64,QUJD");
});

it("shows a picture that came with the conversation without asking", async () => {
  const ask = vi.spyOn(api, "toolImage").mockResolvedValue("QUJD");
  await show("WFla", true);
  expect(ask).not.toHaveBeenCalled();
  expect(picture()).toBe("data:image/png;base64,WFla");
});

it("says why a picture did not load, and tries again", async () => {
  vi.spyOn(api, "toolImage").mockRejectedValueOnce(new Error("No such picture.")).mockResolvedValue("QUJD");
  await show("", true);
  expect(box.textContent).toContain("No such picture.");
  const again = [...box.querySelectorAll("button")].find((button) => button.textContent === "Try again");
  await act(async () => { again?.click(); await new Promise((done) => setTimeout(done, 20)); });
  expect(picture()).toBe("data:image/png;base64,QUJD");
});

it("does not wait on a device that is offline", async () => {
  const ask = vi.spyOn(api, "toolImage").mockResolvedValue("QUJD");
  useAppStore.setState({ threadHosts: { t1: "h" }, environments: { h: { status: "offline" } } as never });
  await show("", true);
  expect(ask).not.toHaveBeenCalled();
  expect(box.textContent).toContain("offline");
});

it("shows the whole output of an open step", async () => {
  const lines = Array.from({ length: 40 }, (_, at) => `line ${at + 1}`).join("\n");
  const step = { ...call("WFla"), content: [{ Text: `${lines}\n` }] } as unknown as ToolCall;
  await act(async () => root.render(<ToolCard call={step} open cwd={null} threadId="t1" onToggle={() => {}} />));
  expect(box.querySelector("pre")?.textContent).toBe(lines);
  expect(box.textContent).not.toContain("more lines");
});
