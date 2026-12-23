import { expect, it, vi } from "vite-plus/test";

import { useAppStore, type EnvironmentState } from "@/runtime/store";

const setSettings = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/api", () => ({ api: { setSettings }, connectedHostIds: () => ["h1"] }));

import { writeSetting } from "./writer";

it("takes back only the setting the host refused", async () => {
  const settings = { client: { theme: "dark" } };
  useAppStore.setState({
    settings,
    primaryHostId: "h1",
    environments: { h1: { id: "h1", settings, threads: {} } as unknown as EnvironmentState },
  });
  let refuse: (why: Error) => void = () => undefined;
  setSettings.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject))).mockResolvedValueOnce(null);
  writeSetting("new_session.model", "opus");
  writeSetting("idle_compact", false);
  refuse(new Error("no"));
  await vi.waitFor(() => expect(useAppStore.getState().settings).toStrictEqual({ ...settings, idle_compact: false }));
  expect(useAppStore.getState().environments.h1?.settings).toStrictEqual({ ...settings, idle_compact: false });
});
