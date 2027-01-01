/** A desktop with its bridge, and two of them linked, for the bridge's tests. */
import { join } from "node:path";

import { Effect } from "effect";
import { expect, vi } from "vite-plus/test";

import type { PeerSummary } from "@/protocol/PeerSummary";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { SubagentTools } from "../agents/subagents.ts";
import { failure } from "../base/errors.ts";
import { type BridgeRequest, registerBridgeSecret } from "../mcp/files.ts";
import { PeerRefusal, type PeerTransport } from "../peers/peers.ts";
import { type TestHost, testHost } from "../test-host.ts";
import { createWorktrees } from "../threads/worktrees.ts";
import { type Bridge, createBridge } from "./bridge.ts";

export const WAIT = { timeout: 20_000, interval: 20 };

export interface Side {
  readonly h: TestHost;
  readonly bridge: Bridge;
  /** Linked desktops as `peers.list` answers them. */
  readonly peers: PeerSummary[];
  /** What went to other desktops. */
  readonly sent: { url: string; body: Record<string, unknown> }[];
  /** A tool call of the session `asking`; answers its words, or rejects with the refusal. */
  readonly tool: (asking: ThreadSummary | string, tool: string, args?: unknown, seconds?: number) => Promise<string>;
  readonly refusal: (asking: ThreadSummary | string, tool: string, args?: unknown) => Promise<string>;
}

export const SECRET = "test-secret";

/** A call as the session's own helper files it, with the secret its launch gave it. */
export const requestOf = (asking: ThreadSummary | string, tool: string, args: unknown, seconds = 120): BridgeRequest => {
  const session = typeof asking === "string" ? asking : asking.id;
  registerBridgeSecret(session, SECRET);
  return {
    id: `r-${Math.random().toString(36).slice(2)}`,
    from: `code:${session}`,
    secret: SECRET,
    tool,
    args,
    deadline: Math.floor(Date.now() / 1000) + seconds,
  };
};

/** `cancels`: a session that stops or is interrupted cancels its checks, as in the host. `sudo` stands in for the system's. */
export async function side(transport?: PeerTransport, cancels = false, sudo?: string): Promise<Side> {
  let subagents: SubagentTools | null = null;
  let made: Bridge | null = null;
  const tools = () => subagents!;
  const h = await testHost({
    extensions: {
      workspace: {
        checkpoint: () => Effect.succeed(null),
        mainCheckout: () => Effect.succeed(null),
        isSameFolder: (a, b) => a === b,
        cancelChecks: (id) => (cancels ? made?.cancelChecks(id) : undefined),
      },
      subagents: {
        targets: (parent) => tools().targets(parent),
        silence: (ids) => tools().silence(ids),
        notifyBlocked: (child, request) => tools().notifyBlocked(child, request),
        isStaleNotice: (message) => tools().isStaleNotice(message),
        gatherReports: (message, queue) => tools().gatherReports(message, queue),
        beginLive: (id) => tools().beginLive(id),
        notLive: (id) => tools().notLive(id),
        readLive: (id) => tools().readLive(id),
        isReport: (message) => tools().isReport(message),
        hasPendingReport: (parentId) => tools().hasPendingReport(parentId),
      },
    },
  });
  subagents = new SubagentTools(h.host);
  // A session with no permission of its own takes this one; a Read Only one is asked about, which `consent.test.ts` covers.
  expect(h.host.settings.set([["new_session.permission_mode", "auto"]], false)).toBe(null);
  const peers: PeerSummary[] = [];
  const sent: Side["sent"] = [];
  const bridge = createBridge(h.host, {
    subagents,
    worktrees: createWorktrees(h.host, { store: join(h.folder, "worktrees") }),
    architecture: { tool: (_asking, name) => Effect.succeed(`${name} answered`) },
    lsp: { tool: (_asking, name) => Effect.succeed(`${name} answered`) },
    usage: h.usage,
    transport: {
      request: (method, url, token, body, patience) => {
        sent.push({ url, body: body as Record<string, unknown> });
        return transport === undefined ? Effect.die("no desktop to ask") : transport.request(method, url, token, body, patience);
      },
    },
    peers: () => peers,
    ...(sudo === undefined ? {} : { sudo }),
  });
  made = bridge;
  const run = (asking: ThreadSummary | string, tool: string, args: unknown, seconds?: number) =>
    bridge.handle(requestOf(asking, tool, args, seconds));
  return {
    h,
    bridge,
    peers,
    sent,
    tool: (asking, tool, args = {}, seconds) => Effect.runPromise(run(asking, tool, args, seconds)),
    refusal: (asking, tool, args = {}) => Effect.runPromise(Effect.flip(run(asking, tool, args))).then((error) => error.message),
  };
}

/** Two desktops, the first linked to the second, whose `/peer-bridge` answers it. */
export async function linked() {
  let far: Side | null = null;
  const transport: PeerTransport = {
    request: (_method, url, _token, body) =>
      Effect.flatMap(far!.bridge.peerHttp({ device: "desktop-a", scopes: ["orchestrate"] }, body), (answer) =>
        answer.status === 200
          ? Effect.succeed(answer.body)
          : Effect.fail(failure(`Could not reach ${url}: refused`, new PeerRefusal("refused"))),
      ),
  };
  const near = await side(transport);
  far = await side();
  const b = far;
  const address = "http://studio";
  near.h.host.db.upsertPeer({
    hostId: b.h.host.environmentId,
    hostName: "Studio Mac",
    address,
    token: "token",
    returnDeviceId: null,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  return { a: near, b };
}

export const started = async (h: TestHost, rest: Partial<ThreadSummary> = {}) => {
  const thread = h.add(rest);
  const before = h.agents.length;
  h.host.sessions.deliver(thread.id, { id: `m-${thread.id}`, text: "go", attachments: [], createdAt: 0 }, false);
  await vi.waitFor(() => expect(h.agents[before]?.prompts).toHaveLength(1), WAIT);
  return { thread, agent: h.agents[before]! };
};
export const pending = async (h: TestHost, id: string): Promise<Extract<PendingRequest, { kind: "question" }>> =>
  vi.waitFor(() => {
    const [request] = h.host.live.state(id).pending;
    expect(request?.kind).toBe("question");
    return request as Extract<PendingRequest, { kind: "question" }>;
  }, WAIT);
export const answer = (h: TestHost, id: string, requestId: string, words: string | readonly string[] | null) =>
  h.host.sessions.tellRunning(id, { type: "answer", requestId, answers: words === null ? null : { answer: words } });
