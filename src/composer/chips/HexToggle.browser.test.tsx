import "@/ui/theme.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { Composer } from "@/composer/Composer";
import { useAppStore } from "@/runtime/store";

afterEach(async () => {
  cleanup();
  useAppStore.setState({ threads: {}, details: {}, projects: [], harnesses: [], environments: {}, threadHosts: {}, primaryHostId: null });
  localStorage.clear();
  await page.viewport(1280, 860);
});

it("keeps the toolbar on one row on a narrow phone, mid-turn", async () => {
  await page.viewport(360, 780);
  const thread = {
    id: "t1", projectId: null, cwd: "/work/one", title: "A session", harness: "claude" as const, model: "opus", effort: "high" as const,
    permission: "full-access" as const, status: "working" as const, statusReason: null, createdAt: 0, lastActivity: 0, lastVisitedAt: null,
    snoozedUntil: null, pinnedAt: null, closedAt: null, position: null, parentId: null, side: false, worktree: null, tokens: 0,
    costUsd: null, context: null, native: false,
  };
  const harnesses = [{
    harness: "claude" as const, name: "Claude Code", enabled: true, problem: null,
    models: [{ id: "opus", name: "A model with a rather long name", efforts: ["high" as const] }], efforts: ["high" as const],
    permissions: ["full-access" as const], capabilities: [], steering: "active" as const, steeringInterruptsTools: false,
    steeringAcceptsAttachments: true, commands: [],
  }];
  const welcome = { host: { capabilities: ["hex-annotate"], machine: null } } as never;
  useAppStore.setState({
    threads: { t1: thread },
    harnesses,
    environments: { h: { id: "h", name: "here", url: "", address: null, isLocal: true, status: "open", welcome, projects: [], threads: { t1: thread }, harnesses, usage: [], settings: { hex_session: "t1" }, peers: [] } },
    threadHosts: { t1: "h" },
    primaryHostId: "h",
  });
  // A draft, so both the stop and the send button stand beside the others.
  localStorage.setItem("m4code.composer.draft.t1", JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "more" }] }] }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <div className="bg-background"><Composer threadId="t1" /></div>
    </QueryClientProvider>,
  );

  const hex = screen.getByRole("button", { name: "Send Hex annotations to this session" });
  const attach = screen.getByRole("button", { name: "Attach files" });
  const stop = screen.getByRole("button", { name: "Stop the turn" });
  const send = screen.getByRole("button", { name: /message/i });
  const middle = (element: Element) => {
    const box = element.getBoundingClientRect();
    return Math.round(box.top + box.height / 2);
  };
  for (const button of [attach, stop, send]) expect(middle(button)).toBe(middle(hex));
  expect(hex.getBoundingClientRect().right).toBeLessThanOrEqual(attach.getBoundingClientRect().left);
  expect(send.getBoundingClientRect().right).toBeLessThanOrEqual(360);
  // The chips before the buttons give way instead of sliding under them.
  const toolbar = hex.parentElement!.parentElement!;
  expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth);
});
