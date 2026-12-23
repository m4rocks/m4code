import { describe, expect, it } from "vite-plus/test";

import { cacheMinutes } from "./compaction.ts";

describe("the prompt cache", () => {
  it("lasts as long as the shortest reported write", () => {
    const hour = { ephemeral_1h_input_tokens: 200 };
    expect(cacheMinutes("claude", { cacheCreation: hour })).toBe(60);
    expect(cacheMinutes("claude", { cacheCreation: { ...hour, ephemeral_5m_input_tokens: 50 } })).toBe(5);
    expect(cacheMinutes("claude", { cache_creation: { ephemeral_5m_input_tokens: 1 } })).toBe(5);
    expect(cacheMinutes("claude", { cachedReadTokens: 8000 })).toBeNull();
    expect(cacheMinutes("codex", null)).toBe(30);
    expect(cacheMinutes("opencode", null)).toBeNull();
  });
});
