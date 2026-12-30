import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ThreadDetails } from "@/runtime/store";

import { harnessFromName, parseSubagentNotice } from "./notice.logic";
import {
  cardCall,
  extractReportPreview,
  phaseLabel,
  resolveSubagentNotices,
  summarizeSubagentGroup,
} from "./subagentNotice.logic";
import type { TimelineRow } from "./timeline.logic";

function thread(overrides: Partial<ThreadSummary> & { id: string; title: string }): ThreadSummary {
  return {
    projectId: null,
    cwd: "/repo",
    harness: "codex",
    model: "gpt-5.4",
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 10_000,
    lastActivity: 18_000,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    parentId: "parent-1",
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    native: false,
    ...overrides,
  };
}

function noticeRow(index: number, text: string, timestamp: number | null = 18_000): Extract<TimelineRow, { kind: "notice" }> {
  return { kind: "notice", key: `notice-${index}`, index, text, error: false, event: null, timestamp };
}

it("matches Vibe by CLI id and display name", () => {
  expect(harnessFromName("vibe")).toBe("vibe");
  expect(harnessFromName("Mistral Vibe")).toBe("vibe");
});

describe("cardCall", () => {
  it("matches both delegate and legacy subagent spawn/send calls without matching delegate_wait or file paths", () => {
    const base = {
      id: "c1",
      kind: "other",
      status: "Done" as const,
      locations: [],
      content: [{ Text: "Started subagent child-1 on Codex. Its report arrives automatically." }],
      details: undefined,
      subagent: null,
      child_thread_id: null,
    };
    const expected = { ref: { action: "spawned", id: "child-1", harnessName: "Codex" } };
    for (const title of ["mcp__m4code__delegate", "m4code: delegate", "delegate", "mcp__m4code__spawn_subagent", "spawn_subagent"]) {
      expect(cardCall({ ...base, title })).toEqual(expected);
    }
    const sendBase = { ...base, content: [{ Text: "Sent to child-1. Its report arrives as a message." }] };
    const sendExpected = { ref: { action: "resumed", id: "child-1", harnessName: null } };
    for (const title of ["mcp__m4code__delegate_send", "m4code: send_subagent_message"]) {
      expect(cardCall({ ...sendBase, title })).toEqual(sendExpected);
    }
    for (const title of ["mcp__m4code__delegate_wait", "delegate_wait", "delegate_list", "delegate_stop", "Read src/delegate.ts"]) {
      expect(cardCall({ ...base, title })).toBeNull();
    }
  });
});

describe("parseSubagentNotice", () => {
  it("parses spawned and reported-back subagent notices", () => {
    expect(parseSubagentNotice("Spawned subagent Ping: GPT-6.2 Astra (Codex).")).toEqual({
      action: "spawned",
      title: "Ping: GPT-6.2 Astra",
      harnessName: "Codex",
      harness: "codex",
    });
    expect(parseSubagentNotice("Subagent Audit auth (Claude Code) reported back.")).toEqual({
      action: "reported",
      title: "Audit auth",
      harnessName: "Claude Code",
      harness: "claude",
    });
    expect(parseSubagentNotice("Subagent Audit auth (Codex) hit a usage limit.")).toEqual({
      action: "limited",
      title: "Audit auth",
      harnessName: "Codex",
      harness: "codex",
    });
    expect(parseSubagentNotice("Context compacted.")).toBeNull();
  });
});

describe("extractReportPreview", () => {
  it("extracts child id and cleaned first-line preview from the hidden report prompt", () => {
    const entries: Entry[] = [
      { Notice: { text: "Subagent Audit (Codex) reported back.", error: false, event: null } },
      { User: "[m4code notice] Subagent sub-42 (Audit, Codex) reported back:\n\n**OK** `gpt-6.2-astra` verified." },
    ];
    expect(extractReportPreview(entries, 0)).toEqual({
      childId: "sub-42",
      preview: "OK gpt-6.2-astra verified.",
    });
  });
});

describe("resolveSubagentNotices & summarizeSubagentGroup", () => {
  it("resolves live status, previews, and summarizes a mixed running/done group", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null, harness: "claude" }),
      "sub-1": thread({
        id: "sub-1",
        title: "Ping: GPT-6.2 Astra",
        harness: "codex",
        status: "idle",
        createdAt: 10_000,
        lastActivity: 18_000,
      }),
      "sub-2": thread({
        id: "sub-2",
        title: "Explore timeline",
        harness: "antigravity",
        status: "working",
        currentStep: "Reading ChatTimeline.tsx",
        createdAt: 11_000,
        lastActivity: 15_000,
      }),
    };
    const details: Record<string, ThreadDetails> = {
      "sub-1": { entries: [{ Agent: "OK gpt-6.2-astra" }], entryTimestamps: [18_000], entryOrigins: [null], state: null },
    };

    const resolved = resolveSubagentNotices(
      [
        noticeRow(1, "Spawned subagent Ping: GPT-6.2 Astra (Codex).", 10_000),
        noticeRow(2, "Spawned subagent Explore timeline (Antigravity).", 11_000),
      ],
      "parent-1",
      [],
      threads,
      details,
    );

    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({
      threadId: "sub-1",
      harness: "codex",
      phase: "done",
      subtitle: "OK gpt-6.2-astra",
      durationMs: 8_000,
    });
    expect(resolved[1]).toMatchObject({
      threadId: "sub-2",
      harness: "antigravity",
      phase: "running",
      subtitle: "Reading ChatTimeline.tsx",
      durationMs: null,
    });

    const summary = summarizeSubagentGroup(resolved);
    expect(summary).toEqual({
      heading: "2 subagents",
      breakdown: "1 working · 1 done",
      tone: "running",
      startedAt: 10_000,
      durationMs: null,
    });
  });

  it("computes settled wall-clock duration once all subagents finish", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null }),
      "sub-1": thread({ id: "sub-1", title: "A", createdAt: 10_000, lastActivity: 15_000, status: "idle" }),
      "sub-2": thread({ id: "sub-2", title: "B", createdAt: 11_000, lastActivity: 18_000, status: "idle" }),
    };
    const resolved = resolveSubagentNotices(
      [noticeRow(1, "Spawned subagent A (Codex).", 10_000), noticeRow(2, "Spawned subagent B (Codex).", 11_000)],
      "parent-1",
      [],
      threads,
      {},
    );
    expect(summarizeSubagentGroup(resolved)).toMatchObject({
      heading: "2 subagents",
      breakdown: "2 done",
      tone: "done",
      durationMs: 8_000,
    });
  });

  it("tracks limited subagents distinctly with their status reason", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null }),
      "sub-1": thread({
        id: "sub-1",
        title: "Audit auth",
        harness: "codex",
        status: "limited",
        statusReason: "You've hit your 5-hour limit; resets at 6:00 PM.",
      }),
      "sub-2": thread({ id: "sub-2", title: "Check CSS", harness: "antigravity", status: "idle" }),
    };
    const resolved = resolveSubagentNotices(
      [
        noticeRow(1, "Spawned subagent Audit auth (Codex).", 10_000),
        noticeRow(2, "Spawned subagent Check CSS (Antigravity).", 10_000),
      ],
      "parent-1",
      [],
      threads,
      {},
    );
    expect(resolved[0]).toMatchObject({
      phase: "limited",
      subtitle: "You've hit your 5-hour limit; resets at 6:00 PM.",
    });
    expect(summarizeSubagentGroup(resolved)).toMatchObject({
      heading: "2 subagents",
      breakdown: "1 limited · 1 done",
      tone: "limited",
    });
  });

  it("gives waiting priority over limited in the group tone", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null }),
      "sub-1": thread({
        id: "sub-1",
        title: "Audit auth",
        harness: "codex",
        status: "needsYou",
      }),
      "sub-2": thread({
        id: "sub-2",
        title: "Check CSS",
        harness: "antigravity",
        status: "limited",
        statusReason: "You've hit your 5-hour limit; resets at 6:00 PM.",
      }),
    };
    const resolved = resolveSubagentNotices(
      [
        noticeRow(1, "Spawned subagent Audit auth (Codex).", 10_000),
        noticeRow(2, "Spawned subagent Check CSS (Antigravity).", 10_000),
      ],
      "parent-1",
      [],
      threads,
      {},
    );
    expect(summarizeSubagentGroup(resolved)).toMatchObject({
      heading: "2 subagents",
      breakdown: "1 waiting · 1 limited",
      tone: "waiting",
    });
  });

  it("resolves live running subagents via notice.threadId and historical fallback even after rename from New session", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null, harness: "claude" }),
      "sub-a": thread({
        id: "sub-a",
        title: "DeepSeek auth check",
        harness: "opencode",
        status: "working",
        currentStep: "Reading auth.rs",
        createdAt: 10_000,
        lastActivity: 11_000,
      }),
      "sub-b": thread({
        id: "sub-b",
        title: "DeepSeek CSS audit",
        harness: "opencode",
        status: "working",
        currentStep: "Inspecting theme.css",
        createdAt: 10_500,
        lastActivity: 11_500,
      }),
    };
    const parentEntries: Entry[] = [
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
      {
        Tool: {
          id: "t1",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [{ Text: "Started subagent sub-a on OpenCode. Its report arrives automatically when its turn ends." }],
          locations: [],
          subagent: null,
        } as unknown as import("@/protocol/ToolCall").ToolCall,
      },
      {
        Tool: {
          id: "t2",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [{ Text: "Started subagent sub-b on OpenCode. Its report arrives automatically when its turn ends." }],
          locations: [],
          subagent: null,
        } as unknown as import("@/protocol/ToolCall").ToolCall,
      },
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
    ];

    const resolved = resolveSubagentNotices(
      [
        noticeRow(0, "Spawned subagent New session (OpenCode).", 10_000),
        noticeRow(3, "Spawned subagent New session (OpenCode).", 10_500),
      ],
      "parent-1",
      parentEntries,
      threads,
      {},
    );
    expect(resolved[0]).toMatchObject({
      threadId: "sub-a",
      title: "DeepSeek auth check",
      phase: "running",
      subtitle: "Reading auth.rs",
    });
    expect(resolved[1]).toMatchObject({
      threadId: "sub-b",
      title: "DeepSeek CSS audit",
      phase: "running",
      subtitle: "Inspecting theme.css",
    });

    // Direct notice.threadId wins immediately even with no tool output or matching title.
    const direct = resolveSubagentNotices(
      [{ ...noticeRow(0, "Spawned subagent New session (OpenCode).", 10_000), threadId: "sub-b" }],
      "parent-1",
      [],
      threads,
      {},
    );
    expect(direct[0]).toMatchObject({ threadId: "sub-b", title: "DeepSeek CSS audit", phase: "running" });

    // Once the subagent finishes and delivers its hidden report prompt, the spawn notice shows that report preview in-place.
    const finishedThreads: Record<string, ThreadSummary> = {
      ...threads,
      "sub-a": { ...threads["sub-a"]!, status: "idle", currentStep: undefined },
    };
    const withReport = resolveSubagentNotices(
      [{ ...noticeRow(0, "Spawned subagent New session (OpenCode).", 10_000), threadId: "sub-a" }],
      "parent-1",
      [
        ...parentEntries,
        { User: "[m4code notice] Subagent sub-a (DeepSeek auth check, OpenCode) reported back:\n\nAll auth checks passed." },
      ],
      finishedThreads,
      {},
    );
    expect(withReport[0]).toMatchObject({
      threadId: "sub-a",
      phase: "done",
      subtitle: "All auth checks passed.",
    });
  });

  it("treats stopped subagents without a stop reason as done, and stopped ones with a reason as stopped", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null }),
      "sub-dormant": thread({
        id: "sub-dormant",
        title: "Review plan",
        harness: "antigravity",
        status: "stopped",
        statusReason: null,
      }),
      "sub-stopped": thread({
        id: "sub-stopped",
        title: "Interrupted review",
        harness: "claude",
        status: "stopped",
        statusReason: "The host stopped during the last turn.",
      }),
    };
    const resolved = resolveSubagentNotices(
      [
        { ...noticeRow(1, "Spawned subagent Review plan (Antigravity).", 10_000), threadId: "sub-dormant" },
        { ...noticeRow(2, "Spawned subagent Interrupted review (Claude Code).", 10_500), threadId: "sub-stopped" },
      ],
      "parent-1",
      [],
      threads,
      {},
    );
    expect(resolved[0]).toMatchObject({ threadId: "sub-dormant", phase: "done" });
    expect(resolved[1]).toMatchObject({
      threadId: "sub-stopped",
      phase: "stopped",
      subtitle: "The host stopped during the last turn.",
    });
    expect(summarizeSubagentGroup(resolved)).toMatchObject({
      breakdown: "1 done · 1 stopped",
      tone: "done",
    });
  });
});

describe("context scout notices", () => {
  const tool = (id: string, title: string, status: "Running" | "Done") =>
    ({ Tool: { id, title, kind: "search", status, content: [], details: null, subagent: null } }) as unknown as Entry;

  it("parses the scout notice", () => {
    expect(parseSubagentNotice("Context scout (Claude Code).")).toEqual({
      action: "scouted",
      title: "Context scout",
      harnessName: "Claude Code",
      harness: "claude",
    });
  });

  it("resolves a hidden side thread by id with its model and live step", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null, harness: "claude" }),
      "scout-1": thread({
        id: "scout-1",
        title: "Context Scout",
        harness: "claude",
        model: "claude-haiku-4-5",
        side: true,
        status: "working",
      }),
    };
    const details: Record<string, ThreadDetails> = {
      "scout-1": {
        entries: [tool("t1", "Read /repo/src/a.ts", "Done"), tool("t2", "Grep scout", "Running")],
        state: null,
      },
    };
    const notice = { ...noticeRow(3, "Context scout (Claude Code)."), threadId: "scout-1" };
    const [item] = resolveSubagentNotices([notice], "parent-1", [], threads, details);
    expect(item).toMatchObject({
      scout: true,
      threadId: "scout-1",
      model: "claude-haiku-4-5",
      phase: "running",
      title: "Context scout",
      subtitle: "Grep scout",
    });
    expect(summarizeSubagentGroup([item!]).heading).toBe("1 context scout");
  });

  it("labels timed-out context scouts as Timed out instead of Stopped", () => {
    const threads: Record<string, ThreadSummary> = {
      "parent-1": thread({ id: "parent-1", title: "Parent", parentId: null, harness: "claude" }),
      "scout-timeout": thread({
        id: "scout-timeout",
        title: "Context Scout",
        harness: "claude",
        model: "claude-haiku-4-5",
        side: true,
        status: "stopped",
        statusReason: "Timed out",
      }),
      "scout-done": thread({
        id: "scout-done",
        title: "Context Scout",
        harness: "claude",
        model: "claude-haiku-4-5",
        side: true,
        status: "stopped",
        statusReason: null,
      }),
    };
    const details: Record<string, ThreadDetails> = {
      "scout-timeout": {
        entries: [{ Agent: "Still reading session.rs..." }],
        state: null,
      },
    };
    const [timedOut, done] = resolveSubagentNotices(
      [
        { ...noticeRow(1, "Context scout (Claude Code)."), threadId: "scout-timeout" },
        { ...noticeRow(2, "Context scout (Claude Code)."), threadId: "scout-done" },
      ],
      "parent-1",
      [],
      threads,
      details,
    );
    expect(timedOut).toMatchObject({
      scout: true,
      phase: "stopped",
      timedOut: true,
      subtitle: "Continued without context pack",
    });
    expect(phaseLabel(timedOut!.phase, timedOut!.action, timedOut!.timedOut)).toBe("Timed out");
    expect(summarizeSubagentGroup([timedOut!])).toMatchObject({
      heading: "1 context scout",
      breakdown: "1 timed out",
      tone: "done",
    });

    expect(done).toMatchObject({
      scout: true,
      phase: "done",
      timedOut: false,
      subtitle: "Gathered context for this task",
    });
    expect(phaseLabel(done!.phase, done!.action, done!.timedOut)).toBe("Scouted");
  });
});
