import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ interruptThread: vi.fn().mockResolvedValue(null) }));

vi.mock("@/runtime/api", () => ({
  api: { interruptThread: mocks.interruptThread },
}));

import { interruptThread } from "./actions";

describe("interruptThread", () => {
  it("stops the turn through the api, which routes to the session's own host", async () => {
    await interruptThread("t1");
    expect(mocks.interruptThread).toHaveBeenCalledWith("t1");
  });
});
