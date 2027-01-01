import { homedir } from "node:os";

import { Deferred, type Duration, Effect, Exit, Option, Scope } from "effect";

import type { Permission } from "@/protocol/Permission";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { Failure, failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { isSubagent } from "../core/sessions.ts";
import { UNNAMED } from "../core/titles.ts";
import type { AgentEvent, Connection } from "../harness/acp/connection.ts";
import { CANNOT_REOPEN, initializeParams, initialMode, reopenMethod } from "../harness/acp/messages.ts";
import { authenticationRequired, RequestError } from "../harness/acp/errors.ts";
import { type Adapter, EMPTY_PLAN, type Environment, type LiveSteering, type SessionPlan } from "../harness/adapter.ts";
import { availableMode, isHostApproved, nativeMode, needsBlock, PERMISSION_LABELS, permissionOf } from "../harness/permission.ts";
import type { Thread } from "../harness/thread/thread.ts";
import type { WriteBlock } from "../platform/write-block.ts";
import { executablePath, harnessModels, setHarnessCommands, setHarnessModels, setHarnessModes, type Settings, subagentAccess } from "../store/settings.ts";
import { type McpProfile, parseProfile, type SessionHost } from "./ports.ts";
import { isConversationUpdate, mergeMeta } from "./rules.ts";

/** What comes from the agent: its events, and the answers to prompts, each tagged with the turn that asked. */
export type AgentNews =
  | { readonly event: AgentEvent }
  | { readonly generation: number; readonly result: { readonly value: unknown } | { readonly error: string } };

/** How long an agent gets to answer a request that is not a prompt. */
const REQUEST_LIMIT = "90 seconds";
/** A model or effort change has to answer promptly: the next message waits behind it. */
const OPTION_LIMIT = "10 seconds";
/** How long a caller waits for a closing agent's process tree to be gone. */
const END_LIMIT = "10 seconds";

/**
 * Whether a session that could not apply its requested options fails its start: bounded workers and delegated children
 * answer to someone, so the refusal reaches them, while a main session keeps running and shows it in its own state.
 * Native children are managed by their harness and never apply options here.
 */
export function failsOnConfigErrors(profile: McpProfile, thread: ThreadSummary): boolean {
  return profile !== "main" || (isSubagent(thread) && !thread.native);
}

export interface AgentOwner {
  readonly host: SessionHost;
  readonly id: string;
  readonly adapter: Adapter;
  readonly folder: () => string;
  readonly thread: Thread;
  readonly post: (news: AgentNews) => void;
  /** The agent's news that waits now. */
  readonly takeNews: () => AgentNews[];
  readonly handle: (event: AgentEvent) => Effect.Effect<void>;
  readonly publishState: () => void;
}

/** The live agent of a session: its process, its own session, and the options set in it. */
export class Agent {
  readonly #owner: AgentOwner;
  #scope: Scope.Closeable | null = null;
  /** The close of the current connection, run once and awaited by every caller. */
  #closing: Effect.Effect<void> | null = null;
  /** Closes started before a rewind replaced the connection, which `end` still waits for. */
  readonly #previousCloses: Effect.Effect<void>[] = [];
  connection: Connection | null = null;
  /** The folder its process was started in, which it keeps wherever its own tools take the session. */
  startedIn: string | null = null;
  sessionId: string | null;
  /** Options and permissions the agent would not take, in words. */
  configErrors: string[] = [];
  /** How this agent takes a mid-turn steer, negotiated when it started. */
  liveSteering: LiveSteering = "followUp";
  /** What the first prompt has to say about m4code's tools. */
  guidance: string | null = null;
  /** The agent lost its memory of the conversation, so the next prompt has to carry it. */
  seedHistory: boolean;
  /** Options the agent takes through a one-off request rather than a session config option. */
  readonly #applied = new Map<string, string>();
  /** Whether this agent advertised that it can reopen its stored session in a new process. */
  #reopens = false;
  /**
   * The permission the user last picked. An agent's mode alone can't say Full Access where the mode it maps to is the
   * adapter's ordinary prompting one, so prompts are approved only on this.
   */
  chosenPermission: Permission | null = null;
  /** Whether its process was started so that it can write only in its project. */
  blocked = false;

  constructor(owner: AgentOwner) {
    this.#owner = owner;
    this.sessionId = owner.host.db.sessionId(owner.id);
    this.seedHistory = owner.host.db.threadMeta(owner.id)["seedHistory"] === true;
  }

  /** The adapter with the modes this process runs in: an agent's own sandbox is off inside the write block. */
  get #adapter(): Adapter {
    const { adapter } = this.#owner;
    return this.blocked && adapter.ownSandbox !== null ? { ...adapter, modes: adapter.ownSandbox.modes } : adapter;
  }

  /** Whether this process is held to its project as the session now asks. */
  isBlockedAsAsked(projectOnly: boolean | undefined, permission: Permission | null): boolean {
    return this.blocked === needsBlock(this.#owner.adapter, projectOnly, permission);
  }

  /** The connection and the session on it, when there are both. */
  get live(): { readonly connection: Connection; readonly sessionId: string } | null {
    return this.connection === null || this.sessionId === null ? null : { connection: this.connection, sessionId: this.sessionId };
  }

  #close(): Effect.Effect<void> {
    if (this.#closing !== null) return this.#closing;
    const scope = this.#scope;
    this.#scope = null;
    this.connection = null;
    if (scope === null) {
      this.#closing = Effect.void;
      return this.#closing;
    }
    // Start the close once on the host's runtime, so interrupting a session cannot stop it halfway, and let every
    // waiter share that same run.
    const done = Deferred.makeUnsafe<void>();
    this.#owner.host.fork(Scope.close(scope, Exit.void).pipe(Effect.ensuring(Deferred.succeed(done, undefined))));
    this.#closing = Effect.timeoutOption(Deferred.await(done), END_LIMIT).pipe(Effect.asVoid);
    return this.#closing;
  }

  /** End the agent, without waiting for it to be gone. */
  terminate(): void {
    this.#owner.host.fork(this.#close());
  }

  /** End the agent and answer once its process tree is gone. */
  end(): Effect.Effect<void> {
    return Effect.all([...this.#previousCloses, this.#close()], { concurrency: "unbounded" }).pipe(Effect.asVoid);
  }

  #request(step: string, method: string, params: unknown, patience: Duration.Input = REQUEST_LIMIT): Effect.Effect<unknown, RequestError> {
    const { connection } = this;
    if (connection === null) return Effect.fail(new RequestError({ message: "the agent stopped" }));
    return Effect.timeoutOption(connection.request(method, params), patience).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          // A request turned away for authentication (starting the agent or its session, say) re-reads the sign-in, so
          // signedOut follows what the CLI says now.
          if (authenticationRequired({ code: error.code ?? null, message: error.message, data: null })) {
            this.#owner.host.recheckSignIn(this.#owner.adapter.harness);
          }
        }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new RequestError({ message: `Timed out while ${step}.` })),
          onSome: (answer) => Effect.succeed(answer),
        }),
      ),
    );
  }

  /** Whether a new process would know `value`: it is in the refreshed catalog but the running session has no such model
   * choice, and this agent can reopen its stored session to pick it up. */
  needsRestartForModel(value: string): boolean {
    const { host, adapter, thread } = this.#owner;
    if (this.connection === null || this.sessionId === null || !this.#reopens) return false;
    const option = thread.option("model");
    if (option === null || option.current === value) return false;
    if (option.choices.some(([id]) => id === value)) return false;
    return harnessModels(host.settings(), adapter.harness).some((model) => model.id === value);
  }

  /** Start the agent and open the thread's session in it, with the options the thread asks for. */
  readonly open = (summary: ThreadSummary, how: { readonly requireResume?: boolean } = {}): Effect.Effect<void, Failure> =>
    Effect.gen({ self: this }, function* () {
      const { host, id, adapter, thread } = this.#owner;
      const settings = host.settings();
      const profile = parseProfile(host.db.threadMeta(id)["mcpProfile"]);
      // Tests and the dev runner point every harness at one fake agent, which needs none of the harness's setup.
      const override = host.launch.overrideServer();
      this.#reopens = false;
      const planned = yield* this.#plan(summary, settings, profile, override !== null);
      const { instructions } = planned;

      const options: [category: string, value: string][] = [];
      if (summary.model) options.push(["model", summary.model]);
      if (summary.effort !== null) options.push(["thought_level", summary.effort]);
      options.push(...planned.plan.options.map(([category, value]): [string, string] => [category, value]));
      const permission = planned.plan.permission ?? summary.permission;
      const model = options.find(([category]) => category === "model")?.[1] ?? null;
      const server = override ?? (yield* adapter.server);
      this.blocked = needsBlock(adapter, summary.projectOnly, permission);
      const plan = this.blocked && override === null && adapter.inBlock ? adapter.inBlock(planned.plan) : planned.plan;
      yield* this.#connect({
        program: server.program,
        args: [...server.args, ...plan.args, ...adapter.launchArgs(model)],
        env: plan.env,
      });

      const initialized = yield* this.#request("starting the agent", "initialize", initializeParams(adapter.protocol.clientMeta)).pipe(
        Effect.mapError((error) => failure(`${adapter.name} didn't start: ${error.message}`)),
      );
      this.liveSteering = adapter.protocol.liveSteering(initialized);
      this.#reopens = reopenMethod(at(initialized, "agentCapabilities"), adapter.reopen) !== null;
      const answer = yield* this.#openSession(initialized, plan, instructions, permission, how.requireResume === true);
      yield* this.#drain(false);
      thread.applySession(answer);
      // An opted-in agent generates its own title after a turn; send the thread's existing name first so resumed
      // or already-named sessions keep m4code's title. Threads still unnamed are named by Titles.fromPrompt.
      if (adapter.protocol.renameFromPrompt && summary.title !== UNNAMED) yield* this.rename(summary.title, true);
      this.#recordCatalog();
      if (thread.commands.length > 0) this.recordCommands();
      yield* this.#applyStartOption();
      // The model first: another one can bring other efforts.
      options.sort(([a], [b]) => Number(a !== "model") - Number(b !== "model"));
      for (const [category, value] of options) yield* this.applyOption(category, value);
      if (permission !== null) yield* this.applyPermission(permission);
      if (failsOnConfigErrors(profile, summary) && this.configErrors.length > 0) return yield* failure(this.configErrors.join(" "));
      if (profile !== "main" && this.permission() !== summary.permission) {
        return yield* failure("The worker could not apply the requested permissions.");
      }
      if (summary.projectOnly === true && !this.blocked && this.permission() !== "read-only") {
        return yield* failure(`${adapter.name} didn't confirm Read-only, which is what keeps this session from writing outside its project.`);
      }
      this.syncRow();
    });

  /** What the harness and m4code's own tools need of the start. */
  readonly #plan = (summary: ThreadSummary, settings: Settings, profile: McpProfile, faked: boolean) =>
    Effect.gen({ self: this }, function* () {
      const { host, adapter, folder } = this.#owner;
      if (faked) {
        this.guidance = null;
        return { plan: EMPTY_PLAN, instructions: null };
      }
      const targets = profile === "main" ? host.launch.subagentTargets(adapter.harness) : [];
      const request = { thread: summary, folder: folder(), profile, targets };
      const off = yield* host.launch.toolsOff(request);
      const configured = executablePath(settings, adapter.harness);
      const prepared = yield* adapter.prepare({
        cwd: folder(),
        name: summary.title,
        childEdits: isSubagent(summary) ? summary.permission !== "read-only" && subagentAccess(settings, adapter.harness).edits : null,
        settings,
        executableOverride: yield* adapter.discover(configured),
        chrome: settings.chrome_default,
        off,
      });
      const tools = yield* Effect.option(host.launch.tools({ ...request, off }));
      const known = Option.isSome(tools);
      this.guidance = host.launch.promptGuidance(known ? off : [...off, "sessions", "update_progress"], profile, targets.length > 0);
      if (!known) return { plan: prepared, instructions: null };
      const { server, instructions } = tools.value;
      return { plan: yield* adapter.configureMcp(server, prepared, { instructions, cwd: folder() }), instructions };
    });

  readonly #connect = (how: { program: string; args: readonly string[]; env: Environment }) =>
    Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.make();
      if (this.#closing !== null) this.#previousCloses.push(this.#closing);
      this.#scope = scope;
      this.#closing = null;
      this.startedIn = this.#owner.folder();
      const { launch } = this.#owner.host;
      const { adapter } = this.#owner;
      const cwd = this.startedIn;
      const connection = yield* Effect.gen({ self: this }, function* () {
        // Made before the process and closed after it, as they share the scope.
        const block: WriteBlock | null = this.blocked ? yield* launch.block(cwd, adapter.files(homedir())) : null;
        const sandboxOff = block === null || adapter.ownSandbox === null || launch.overrideServer() !== null ? [] : yield* adapter.ownSandbox.environment(block.scratch);
        const env = yield* launch.environment([...how.env, ...Object.entries(block?.env ?? {}), ...sandboxOff]);
        const asked = { ...how, env, cwd };
        return yield* launch.connect(block === null ? asked : yield* block.wrap(asked), (event) => {
          // News of an agent that was replaced is nobody's.
          if (this.#scope === scope) this.#owner.post({ event });
        });
      }).pipe(Scope.provide(scope));
      this.connection = connection;
    });

  readonly #openSession = (
    initialized: unknown,
    plan: SessionPlan,
    instructions: string | null,
    permission: Permission | null,
    requireResume: boolean,
  ) =>
    Effect.gen({ self: this }, function* () {
      const { folder, thread, id } = this.#owner;
      const adapter = this.#adapter;
      const capabilities = at(initialized, "agentCapabilities");
      // The same fields open a new, loaded or resumed session, so the agent gets the instructions every time.
      const extra = instructions === null ? null : adapter.protocol.sessionMeta(initialized, instructions);
      const params = {
        cwd: folder(),
        mcpServers: plan.mcpServers,
        ...plan.params,
        _meta: extra === null ? plan.meta : mergeMeta(plan.meta, extra),
        ...initialMode(capabilities, permission === null ? null : nativeMode(adapter, permission)),
      };
      if (this.sessionId === null) return yield* this.#newSession(params);
      const method = reopenMethod(capabilities, adapter.reopen);
      if (method === null) return yield* failure(`${adapter.name} cannot reopen this session: ${CANNOT_REOPEN}.`);
      const reopened = yield* Effect.result(this.#request("opening the session", `session/${method}`, { ...params, sessionId: this.sessionId }));
      yield* this.#drain(true);
      if (reopened._tag === "Success") return reopened.success;
      if (requireResume) return yield* failure(`${adapter.name} could not reopen the session: ${reopened.failure.message}`);
      // The harness lost the session (deleted, expired): start a fresh one and seed it with the transcript.
      yield* Effect.logWarning("reopen failed, starting fresh", { thread: id, why: reopened.failure.message });
      this.seedHistory = thread.entries.length > 0;
      return yield* this.#newSession(params);
    });

  readonly #newSession = (params: object) =>
    Effect.gen({ self: this }, function* () {
      const { host, id, adapter } = this.#owner;
      const answer = yield* this.#request("starting a session", "session/new", params).pipe(
        Effect.mapError((error) => failure(`${adapter.name} couldn't start a session: ${error.message}`)),
      );
      const sessionId = text(at(answer, "sessionId"));
      if (sessionId === null) return yield* failure("the agent named no session");
      host.db.setSessionId(id, sessionId);
      this.sessionId = sessionId;
      return answer;
    });

  /**
   * Take in the updates queued behind a session request's reply. Commands, modes and usage apply at once: an adapter's
   * first mode update would otherwise overwrite the thread's own mode later. The conversation a `session/load` replays
   * is dropped, since the store's copy is the one that counts.
   */
  readonly #drain = (replayed: boolean) =>
    Effect.gen({ self: this }, function* () {
      const { thread, takeNews, handle } = this.#owner;
      const later: AgentEvent[] = [];
      for (const news of takeNews()) {
        if (!("event" in news)) continue;
        const { event } = news;
        if (event.type !== "update") later.push(event);
        else if (event.sessionId !== this.sessionId) continue;
        else if (!isConversationUpdate(event.update)) thread.apply(event.update);
        else if (!replayed) later.push(event);
      }
      for (const event of later) yield* handle(event);
    });

  /** What a new session answered about the harness's models and modes is the freshest catalog there is: keep it in the
   * settings, where the harness page and the model picker read it. */
  #recordCatalog(): void {
    const { thread, adapter } = this.#owner;
    const { harness } = adapter;
    this.#record("models", (settings) => {
      const option = thread.option("model");
      if (option !== null) {
        const known = new Map(harnessModels(settings, harness).map((model) => [model.id, model.efforts]));
        // Claude Code's `default` ("Default (recommended)") names no model, so it is no choice in the catalog.
        const models = option.choices.filter(([id]) => id !== "" && id !== "default").map(([id, name]) => ({ id, name, efforts: known.get(id) ?? null }));
        setHarnessModels(settings, harness, models);
      }
      setHarnessModes(settings, harness, thread.modes);
    });
  }

  /** The commands a session advertised, kept for the harness so a box with no session yet can offer them too. */
  recordCommands(): void {
    const { thread, adapter } = this.#owner;
    this.#record("commands", (settings) => {
      setHarnessCommands(settings, adapter.harness, thread.commands);
    });
  }

  #record(what: string, change: (settings: Settings) => void): void {
    const why = this.#owner.host.editSettings(change);
    if (why !== null) this.#owner.host.fork(Effect.logWarning(`the ${what} ${this.#owner.adapter.name} reported were not saved`, why.message));
  }

  readonly #applyStartOption = () =>
    Effect.gen({ self: this }, function* () {
      const { thread, adapter, id } = this.#owner;
      const option = adapter.protocol.startOption(thread.config);
      if (option === null) return;
      const params = { sessionId: this.sessionId, configId: option.id, value: option.value };
      const set = yield* Effect.result(this.#request("applying session options", "session/set_config_option", params, OPTION_LIMIT));
      if (set._tag === "Success") thread.applySession(set.success);
      else yield* Effect.logWarning("the agent refused its start option", { thread: id, option: option.id, why: set.failure.message });
    });

  /** Apply one session option. Answers the failure sentence when the agent refused or did not answer. */
  readonly applyOption = (category: string, value: string): Effect.Effect<string | null> =>
    Effect.gen({ self: this }, function* () {
      const { thread, adapter, publishState } = this.#owner;
      const { live } = this;
      const option = thread.option(category);
      if (option === null) {
        if (live === null || value === "") return null;
        const { sessionId } = live;
        // Older adapters take the model, and agents that report only ACP modes the mode, through requests of their own.
        if (category === "model") {
          const set = yield* Effect.result(
            this.#request("applying session options", "session/set_model", { sessionId, modelId: value }, OPTION_LIMIT),
          );
          if (set._tag === "Failure") {
            const why = `${adapter.name} kept its own model instead of ${value}: ${set.failure.message}`;
            this.configErrors.push(why);
            return why;
          }
          this.#applied.set(category, value);
          return null;
        } else if (category === "mode") {
          const set = yield* Effect.result(
            this.#request("applying session options", "session/set_mode", { sessionId, modeId: value }, OPTION_LIMIT),
          );
          if (set._tag === "Failure") return null;
          thread.mode = value;
          publishState();
        }
        return null;
      }
      if (option.current === value || live === null) return null;
      const params = { sessionId: live.sessionId, configId: option.id, value };
      const set = yield* Effect.result(
        this.#request("applying session options", "session/set_config_option", params, OPTION_LIMIT),
      );
      if (set._tag === "Failure") {
        const why = `${option.name} could not be set to ${value}: ${set.failure.message}`;
        this.configErrors.push(why);
        return why;
      }
      thread.applySession(set.success);
      if (at(set.success, "configOptions") === undefined) {
        thread.config = thread.config.map((other) => (other.id === option.id ? { ...other, current: value } : other));
      }
      this.configErrors = this.configErrors.filter((error) => !error.startsWith(option.name));
      return null;
    });

  readonly applyPermission = (permission: Permission): Effect.Effect<void> =>
    Effect.gen({ self: this }, function* () {
      const { thread } = this.#owner;
      const adapter = this.#adapter;
      this.chosenPermission = permission;
      const mode = availableMode(adapter, permission, thread.modes);
      if ("refusal" in mode) {
        this.configErrors.push(`${PERMISSION_LABELS[permission]} is unavailable: ${mode.refusal}`);
        return;
      }
      const { live } = this;
      if (thread.mode === mode.id || live === null) return;
      const { sessionId } = live;
      const config = thread.option("mode");
      const set = yield* Effect.result(
        config === null
          ? this.#request("applying permissions", "session/set_mode", { sessionId, modeId: mode.id })
          : this.#request("applying permissions", "session/set_config_option", { sessionId, configId: config.id, value: mode.id }),
      );
      if (set._tag === "Failure") {
        this.configErrors.push(`Permissions stayed as they were: ${set.failure.message}`);
        return;
      }
      thread.applySession(set.success);
      thread.mode = mode.id;
    });

  /**
   * The permission the agent's live mode stands for. Where two permissions share a mode and the host tells them apart
   * (Full Access it approves for), the user's pick decides; a host-approved one is never read from the mode alone, so
   * the row keeps what the user chose rather than taking Full Access from it.
   */
  permission(): Permission | null {
    const { thread } = this.#owner;
    const adapter = this.#adapter;
    if (thread.mode === null) return null;
    if (this.chosenPermission !== null && nativeMode(adapter, this.chosenPermission) === thread.mode) return this.chosenPermission;
    const permission = permissionOf(adapter, thread.mode);
    return permission !== null && isHostApproved(adapter, permission) ? null : permission;
  }

  /** What the agent's `category` option is set to. */
  choice(category: string): string | null {
    const option = this.#owner.thread.option(category);
    return option === null ? (this.#applied.get(category) ?? null) : option.current;
  }

  /** Mirror the live model, effort and permission onto the thread's row. */
  syncRow(): void {
    const { host, id } = this.#owner;
    host.db.setOptions(id, this.choice("model"), this.choice("thought_level"), this.permission());
    host.publishRow(id);
  }

  readonly rename = (title: string, fromPrompt = false): Effect.Effect<void> =>
    Effect.suspend(() => {
      const protocol = this.#owner.adapter.protocol;
      const method = protocol.renameMethod;
      if (method === null || this.live === null) return Effect.void;
      // An early title only goes to an agent that opted in; the others keep their own naming.
      if (fromPrompt && !protocol.renameFromPrompt) return Effect.void;
      return Effect.ignore(this.#request("renaming the session", method, { sessionId: this.live.sessionId, title }));
    });

  /** Steer `prompt` into the running turn. Whether the agent took it within `patience`. With `recall`, one it has not
   * read when the turn ends is withdrawn and named in the prompt's answer, as `_meta.m4code.unreadSteers`. */
  readonly inject = (prompt: readonly object[], patience: "90 seconds" | "5 seconds", recall = false): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      if (this.live === null) return Effect.succeed(false);
      const { connection, sessionId } = this.live;
      const params = { sessionId, prompt, _meta: { steering: { idleBehavior: "promptRequired", ...(recall ? { recallUnread: true } : {}) } } };
      return Effect.timeoutOption(connection.request("_session/steering", params), patience).pipe(
        Effect.map((answer) => Option.isSome(answer) && at(answer.value, "outcome") === "injected"),
        Effect.orElseSucceed(() => false),
      );
    });

  /** Prompt the agent. Its answer comes back as news, tagged with the turn. */
  prompt(prompt: readonly object[], generation: number): void {
    if (this.live === null) return;
    const { connection, sessionId } = this.live;
    const { post, host } = this.#owner;
    host.fork(
      connection.request("session/prompt", { sessionId, prompt }).pipe(
        Effect.match({
          onFailure: (error) => post({ generation, result: { error: error.message } }),
          onSuccess: (value) => post({ generation, result: { value } }),
        }),
      ),
    );
  }
}
