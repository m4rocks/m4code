/**
 * Answers the calls agents make through m4code's MCP server, and those linked desktops forward. Answering here, in the
 * host, means a tool works with no window open and reaches across devices.
 */
import { Cause, type Deferred, Effect, type Scope } from "effect";

import type { PeerSummary } from "@/protocol/PeerSummary";

import { word } from "../agents/args.ts";
import type { SubagentTools } from "../agents/subagents.ts";
import type { Architecture } from "../architecture/architecture.ts";
import { type Failure, failure } from "../base/errors.ts";
import { at, count, isObject, list, text } from "../base/json.ts";
import { OneShot } from "../base/one-shot.ts";
import { firstChars } from "../base/text.ts";
import { Checks, runCheck } from "../checks/checks.ts";
import { runAsAdmin, runWithSecret, type SecretNeeds } from "../checks/with-secret.ts";
import type { Host } from "../host.ts";
import type { LspPool } from "../lsp/pool.ts";
import { overrideServer } from "../harness/registry.ts";
import { OUTSIDE_TOOLS, profileAllows } from "../mcp/features.ts";
import { type Answer, answerRequest, type BridgeRequest, CANCEL, DETACH_ASK, GATED_TOOLS, takeRequests, verifyBridgeSecret } from "../mcp/files.ts";
import { progressPlan, progressReply } from "../mcp/progress.ts";
import { LSP_TOOLS, SECRET_TOOLS, SUBAGENT_TOOLS } from "../mcp/tool-names.ts";
import type { PeerTransport } from "../peers/peers.ts";
import type { Identity } from "../server/auth.ts";
import type { PeerAnswer } from "../server/http.ts";
import { parseProfile } from "../session/ports.ts";
import { HARNESSES } from "../store/wire.ts";
import type { WorktreeService } from "../threads/worktrees.ts";
import type { Usage } from "../usage/usage.ts";
import { backgroundCalls, stoppable } from "./background.ts";
import { ALREADY_ALLOWED, type Gate, gateFor } from "./consent.ts";
import { managing } from "./manage.ts";
import { questions } from "./questions.ts";
import { forwarder } from "./routing.ts";
import { reading } from "./sessions.ts";

/** How often the request folder is read. */
const TICK_MS = 200;

/** Kept back from a `run_as_admin` or `run_with_secret` call, so that word of a command that ran out of time is still read: trying to end one
 * that runs as administrator, and reading what it printed, each wait before they give up. */
const SECRET_ENDING_MS = 15_000;

export interface BridgeNeeds {
  readonly subagents: SubagentTools;
  readonly worktrees: Pick<WorktreeService, "describe" | "switchAfterTurn" | "deleteNamed">;
  readonly architecture: Pick<Architecture, "tool">;
  readonly lsp: Pick<LspPool, "tool">;
  readonly usage: Pick<Usage, "overview">;
  readonly transport: PeerTransport;
  /** This host's linked and discovered desktops, as `peers.list` answers them. */
  readonly peers: () => readonly PeerSummary[];
  /** Stands in for the system's `sudo` in a test. */
  readonly sudo?: string;
}

export interface Bridge {
  /** Reads and answers the request folder until the scope closes. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** `POST /peer-bridge`. */
  readonly peerHttp: (caller: Identity, body: unknown) => Effect.Effect<PeerAnswer>;
  readonly cancelChecks: (sessionId: string) => void;
  /** One call of a session's agent. */
  readonly handle: (request: BridgeRequest) => Effect.Effect<string, Failure>;
}

/** The tools a call of which can outlast an agent's patience, and whether it may be cut off while it runs: the others
 * are changing something once allowed, so a stop only takes their question back. */
const LONG_TOOLS: ReadonlyMap<string, "stoppable" | "once allowed"> = new Map([
  ["send_session_message", "stoppable"],
  ...[...GATED_TOOLS].filter((tool) => tool !== "send_session_message").map((tool) => [tool, "once allowed"] as const),
]);

/** Arguments in one order, so that a retry that only reorders them is known. */
const sorted = (args: unknown): unknown => (isObject(args) ? Object.entries(args).sort(([a], [b]) => (a < b ? -1 : 1)) : args);

/** For the calls that reach no other session, which never ask their gate. */
const NOT_GATED: Gate = () => Effect.die("this call has no gate");

/** The session a request came from: `code:<session id>`. */
const requester = (from: string): string => from.slice(from.indexOf(":") + 1);

export function createBridge(host: Host, needs: BridgeNeeds): Bridge {
  const forward = forwarder(host, needs.transport);
  const read = reading(host, { forward, peers: needs.peers, usage: needs.usage });
  const manage = managing(host, { forward, peers: needs.peers, subagents: needs.subagents });
  const ask = questions(host);
  const checks = new Checks();
  const checkNeeds = ask.approval;
  const lastingNeeds = ask.lastingApproval;
  const background = backgroundCalls(host, checks);

  /**
   * A worker's profile limits it here too, not only in the server that lists its tools: a request is a file, which
   * anything that writes to the data folder can make.
   */
  const refused = (asking: string, tool: string): Failure | null => {
    const thread = host.db.thread(asking);
    if (thread === null) return failure("Unknown session.");
    if (thread.projectOnly === true && OUTSIDE_TOOLS.includes(tool)) {
      return failure(`The user lets this session write only in its project, so it may not use ${tool}.`);
    }
    const profile = parseProfile(host.db.threadMeta(asking)["mcpProfile"]);
    return profileAllows(profile, tool) ? null : failure(`This session may not use ${tool}.`);
  };

  const answer = (asking: string, request: BridgeRequest, gate: Gate): Effect.Effect<string, Failure> => {
    const { tool, args } = request;
    const deadline = request.deadline * 1000;
    switch (tool) {
      case "list_devices":
        return Effect.sync(read.listDevices);
      case "list_code_sessions":
        return read.list(asking, args);
      case "search_sessions":
        return read.search(asking, args);
      case "search_projects":
        return read.projects(args);
      case "read_code_session":
        return read.readSession(args);
      case "list_models":
        return read.models(asking, args);
      case "set_model":
        return manage.setModel(asking, args, gate);
      case "start_code_session":
        return manage.start(asking, args, gate);
      case "send_session_message":
        return manage.send(asking, args, deadline, gate);
      case "set_session_device":
        return manage.move(asking, args, gate);
      case "close_session":
        return manage.close(asking, args, gate);
      case "list_worktrees":
        return needs.worktrees.describe(asking).pipe(Effect.mapError((error) => failure(error.message)));
      case "switch_worktree": {
        const wanted = word(args, "worktree");
        if (wanted === null) return Effect.fail(failure("Name the worktree: `main`, one list_worktrees prints, or a new name."));
        const base = text(at(args, "base")) === "current" ? "current" : "main";
        return needs.worktrees.switchAfterTurn(asking, wanted, base).pipe(Effect.mapError((error) => failure(error.message)));
      }
      case "delete_worktree": {
        const wanted = word(args, "worktree");
        if (wanted === null) return Effect.fail(failure("Name the worktree: one list_worktrees prints."));
        const discard = at(args, "discard") === true;
        return needs.worktrees.deleteNamed(asking, wanted, discard).pipe(Effect.mapError((error) => failure(error.message)));
      }
      case "architecture_map":
      case "architecture_lookup":
        return needs.architecture.tool(asking, tool, args);
      case "update_progress": {
        const plan = progressPlan(args);
        if (plan instanceof Error) return Effect.fail(plan);
        const running = host.sessions.running(asking);
        const startedAt = host.live.state(asking).turnStartedAt;
        if (!running || startedAt === null || (request.createdAt !== undefined && request.createdAt < startedAt)) {
          return Effect.fail(failure("No active turn to update."));
        }
        const reply = new OneShot<boolean>();
        if (!running.send({ type: "progress", startedAt, plan, reply })) return Effect.fail(failure("The turn ended."));
        return reply.wait.pipe(Effect.flatMap((ok) => ok ? Effect.succeed(progressReply(plan)) : Effect.fail(failure("The turn ended."))));
      }
      case "ask_user_async":
        return ask.askLater(asking, args);
    }
    if ((LSP_TOOLS as readonly string[]).includes(tool)) return needs.lsp.tool(asking, tool, args);
    if ((SUBAGENT_TOOLS as readonly string[]).includes(tool)) return needs.subagents.tool(asking, tool, args, deadline);
    return Effect.fail(failure(`m4code has no answer for ${tool}.`));
  };

  /** `run_check`, which goes on in the background for an agent that would cancel it. */
  const check = (asking: string, request: BridgeRequest): Effect.Effect<string, Failure> => {
    const windowMs = background.window(asking);
    if (windowMs === null) {
      const stop = checks.begin(asking, request.id);
      // The check answers a little before its deadline, as every tool does.
      return runCheck(host, checkNeeds, asking, request.args, request.deadline * 1000 - 2_000, stop).pipe(
        Effect.ensuring(Effect.sync(() => checks.end(request.id))),
      );
    }
    // A worker's parent hears from it when its turn ends, so a later message would be lost.
    const worker = parseProfile(host.db.threadMeta(asking)["mcpProfile"]) !== "main";
    return background.run(
      {
        session: asking,
        id: request.id,
        key: ["run_check", ...["command", "cwd", "runner", "timeout_seconds"].map((name) => at(request.args, name))],
        label: `run_check \`${firstChars(String(at(request.args, "command")), 240)}\``,
        ...(worker ? { callAgain: "Still running. Call run_check again with the same arguments to wait for it." } : {}),
        work: (stop, deadline) => runCheck(host, worker ? checkNeeds : lastingNeeds, asking, request.args, deadline, stop),
      },
      windowMs,
    );
  };

  /** `run_as_admin` and `run_with_secret`. For an agent that would cancel the call the card stays, also when its turn ends, and
   * the result comes as a message. */
  const withSecret = (asking: string, request: BridgeRequest): Effect.Effect<string, Failure> => {
    const windowMs = background.window(asking);
    const recheck = <A>(effect: Effect.Effect<A, Failure>): Effect.Effect<A, Failure> =>
      Effect.flatMap(effect, (value) => {
        const no = refused(asking, request.tool);
        return no === null ? Effect.succeed(value) : Effect.fail(no);
      });
    const work = (stop: Deferred.Deferred<void>, deadline: number) => {
      const needed: SecretNeeds = {
        ask: (asked, patienceMs) => recheck(ask.askSecret(asking, request.id, asked, patienceMs, stop, windowMs !== null)),
        approve: (asked, patienceMs) => recheck(ask.askAdmin(asking, asked, patienceMs, stop, windowMs !== null)),
        sudo: needs.sudo,
      };
      return (request.tool === "run_as_admin" ? runAsAdmin : runWithSecret)(host, needed, asking, request.args, deadline, stop);
    };
    if (windowMs !== null) {
      const label = `${request.tool} \`${firstChars(list(at(request.args, "command")).join(" "), 240)}\``;
      return background.run({ session: asking, id: request.id, key: [request.tool, sorted(request.args)], label, work }, windowMs);
    }
    const stop = checks.begin(asking, request.id);
    return work(stop, request.deadline * 1000 - SECRET_ENDING_MS).pipe(Effect.ensuring(Effect.sync(() => checks.end(request.id))));
  };

  /** Wraps a gate so turning on projectOnly while an approval card is open still blocks execution. */
  const guardedGate = (asking: string, tool: string, gate: Gate): Gate => (describe) =>
    Effect.flatMap(gate(describe), () => {
      const no = refused(asking, tool);
      return no === null ? Effect.void : Effect.fail(no);
    });

  /** Any other long call of an agent that would cancel it. */
  const longCall = (asking: string, request: BridgeRequest, windowMs: number, how: "stoppable" | "once allowed") =>
    background.run(
      {
        session: asking,
        id: request.id,
        key: [request.tool, sorted(request.args)],
        label: request.tool,
        work: (stop, deadline) => {
          const gate = guardedGate(asking, request.tool, gateFor(host, { approvals: ask.lastingApproval, asking, stop, deadline }));
          const work = answer(asking, { ...request, deadline: Math.floor(deadline / 1000) }, gate);
          return how === "stoppable" ? stoppable(stop, work) : work;
        },
      },
      windowMs,
    );

  /**
   * Starts one call. What has to be on record before anything can stop it (a question, a check) happens now, and the rest
   * is the effect it answers with.
   */
  const begin = (request: BridgeRequest): Effect.Effect<string, Failure> => {
    const asking = requester(request.from);
    if (!verifyBridgeSecret(asking, request.secret, overrideServer() !== null)) return Effect.fail(failure("Invalid session credential."));
    const no = refused(asking, request.tool);
    if (no !== null) return Effect.fail(no);
    if (request.tool === "ask_user") return ask.askUser(asking, request.args, request.deadline * 1000, request.id);
    if ((SECRET_TOOLS as readonly string[]).includes(request.tool)) return withSecret(asking, request);
    if (request.tool === "run_check") return check(asking, request);
    const windowMs = background.window(asking);
    if (windowMs !== null) {
      const how = LONG_TOOLS.get(request.tool);
      if (how !== undefined) return longCall(asking, request, windowMs, how);
      // The child's report arrives by itself, so a wait only has to end in time. Two seconds are for `timeLeft`.
      if (request.tool === "delegate_wait") {
        const deadline = Math.ceil((Date.now() + windowMs) / 1000) + 2;
        return Effect.suspend(() => answer(asking, { ...request, deadline }, NOT_GATED));
      }
    }
    if (!GATED_TOOLS.has(request.tool)) return Effect.suspend(() => answer(asking, request, NOT_GATED));
    // On record now, like a check, so that nothing that stops it can come before there is something to stop.
    const stop = checks.begin(asking, request.id);
    // Refused a little before the deadline, so that the refusal is still read.
    const gate = guardedGate(asking, request.tool, gateFor(host, { approvals: ask.approval, asking, stop, deadline: request.deadline * 1000 - 2_000 }));
    return Effect.suspend(() => answer(asking, request, gate)).pipe(Effect.ensuring(Effect.sync(() => checks.end(request.id))));
  };

  /** Word from a helper that stopped waiting for a call. */
  const abandoned = (request: BridgeRequest): void => {
    const id = word(request.args, "id");
    if (id === null) return;
    const asking = requester(request.from);
    if (request.tool === DETACH_ASK) host.sessions.tellRunning(asking, { type: "defer", requestId: id });
    else checks.cancel(asking, id);
  };

  const respond = (request: BridgeRequest, reply: Answer): void => {
    // Nobody reads an answer past the deadline; the file would only linger.
    if (request.deadline * 1000 <= Date.now()) return;
    answerRequest(host.data, request.id, reply);
  };

  const run = (request: BridgeRequest, work: Effect.Effect<string, Failure>) =>
    work.pipe(
      Effect.match({
        onSuccess: (words) => ({ ok: true, text: words }),
        onFailure: (error) => ({ ok: false, text: error.message }),
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.as(Effect.logError("a tool call broke", { tool: request.tool }, cause), {
              ok: false,
              text: "m4code could not answer this call.",
            }),
      ),
      Effect.flatMap((reply) => Effect.sync(() => respond(request, reply))),
      Effect.catchCause((cause) => Effect.logWarning("a tool call's answer was not written", cause)),
    );

  const start = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    yield* Effect.addFinalizer(() => background.close);
    const pass = Effect.gen(function* () {
      const taken = yield* Effect.promise(() => takeRequests(host.data));
      // Word that a call was given up can be collected in the same scan as the call: the call goes first.
      const givingUp = (request: BridgeRequest) => Number(request.tool === DETACH_ASK || request.tool === CANCEL);
      for (const request of taken.sort((a, b) => givingUp(a) - givingUp(b))) {
        if (givingUp(request) === 1) abandoned(request);
        // Each call answers on its own: a question or a wait must not hold up the rest.
        else yield* run(request, begin(request)).pipe(Effect.forkIn(scope, { startImmediately: true }));
      }
    });
    yield* Effect.forever(
      Effect.andThen(
        pass.pipe(Effect.catchCause((cause) => Effect.logError("reading tool calls failed", cause))),
        Effect.sleep(TICK_MS),
      ),
    ).pipe(Effect.forkScoped);
  });

  /** A call forwarded by a linked desktop. Never forwarded again, so routing stays one hop and cannot loop. */
  const fromPeer = (body: Readonly<Record<string, unknown>>, tool: string): Effect.Effect<string, Failure> => {
    const args = body["args"] ?? null;
    const given = body["origin"];
    const [id, title] = [text(at(given, "id")), text(at(given, "title"))];
    const origin =
      at(given, "kind") === "session" && id !== null && title !== null ? ({ kind: "session", id, title } as const) : null;
    const from = HARNESSES.find((known) => known === body["fromHarness"]) ?? null;
    const seconds = count(body["deadline"]);
    const deadline = seconds === null ? Date.now() + 240_000 : seconds * 1000;
    switch (tool) {
      case "list_code_sessions":
        return Effect.sync(() => read.listLocal("", args, false));
      case "search_sessions":
        return Effect.sync(() => read.searchLocal("", args, false));
      case "search_projects":
        return Effect.sync(() => read.projectsLocal(args));
      case "read_code_session":
        return read.readLocal(args);
      case "list_models":
        return read.modelLines("");
      case "start_worktree_session":
        if (word(args, "worktree") === null) return Effect.fail(failure("Name the worktree to start in."));
        return manage.startLocal("", origin, from, args, ALREADY_ALLOWED);
      case "start_code_session":
        return manage.startLocal("", origin, from, args, ALREADY_ALLOWED);
      case "send_session_message":
        return manage.sendLocal("", origin, from, args, deadline, ALREADY_ALLOWED);
      case "set_model":
        return manage.setModelLocal("", args, ALREADY_ALLOWED);
      case "close_session": {
        // Set only by the desktop moving a session, never by an agent: how many entries it took along.
        const [moved, thread] = [count(at(args, "moved")), text(at(args, "id"))];
        return moved !== null && thread !== null ? manage.leaveMoved(thread, moved) : manage.closeLocal(args, ALREADY_ALLOWED);
      }
      case "export_session":
        return manage.exportLocal(args);
      case "receive_session":
        return manage.receiveLocal(args, text(body["fromHost"]));
      default:
        return Effect.fail(failure(`m4code peer bridge does not handle ${tool}.`));
    }
  };

  return {
    start,
    cancelChecks: (sessionId) => checks.cancel(sessionId),
    handle: begin,
    peerHttp: (caller, body) => {
      if (!caller.scopes.includes("orchestrate")) return Effect.succeed({ status: 403, body: null });
      const tool = isObject(body) ? text(body["tool"]) : null;
      if (!isObject(body) || tool === null) return Effect.succeed({ status: 400, body: { error: "missing field `tool`" } });
      return fromPeer(body, tool).pipe(
        Effect.match({
          onSuccess: (words) => ({ ok: true, text: words }),
          onFailure: (error) => ({ ok: false, text: error.message }),
        }),
        Effect.map((reply) => ({ status: 200, body: reply })),
      );
    },
  };
}
