import { expect, test } from "vite-plus/test";

import { modelName } from "./modelName";

type State = Parameters<typeof modelName>[0];

const listing = (name: string) => [{ harness: "codex", models: [{ id: "gpt-6-sol", name }] }];
const state = {
  harnesses: listing("6 Sol"),
  threadHosts: { child: "laptop" },
  environments: { laptop: { harnesses: listing("6 Sol (laptop)") } },
  details: { child: { state: { config: [{ category: "model", choices: [["gpt-6-luna", "6 Luna"]] }] } } },
} as unknown as State;

test("a model goes by its name on the computer its session runs on", () => {
  expect(modelName(state, "child", "codex", "gpt-6-sol")).toBe("6 Sol (laptop)");
  expect(modelName(state, null, "codex", "gpt-6-sol")).toBe("6 Sol");
});

test("one left out in Settings goes by the name the running agent gives it, and one nobody lists by its id", () => {
  expect(modelName(state, "child", "codex", "gpt-6-luna")).toBe("6 Luna");
  expect(modelName(state, "child", "codex", "gpt-5")).toBe("gpt-5");
  expect(modelName(state, "child", "codex", null)).toBeNull();
});
