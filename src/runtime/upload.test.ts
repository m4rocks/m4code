import { expect, it, vi } from "vite-plus/test";

const connection = vi.fn(() => Promise.resolve({ url: "ws://127.0.0.1:1/ws", token: "local" }));
vi.mock("@/platform", () => ({ getPlatform: () => Promise.resolve({ connection }) }));

import { downloadAttachment } from "./upload";

it("never asks this machine for what a disconnected host holds", async () => {
  const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("x"));
  await expect(downloadAttachment("a1", "remote-1")).rejects.toThrow("not connected");
  expect(fetched).not.toHaveBeenCalled();
  await downloadAttachment("a1");
  expect(fetched).toHaveBeenCalledOnce();
});
