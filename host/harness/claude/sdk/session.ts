import {
  query,
  renameSession as sdkRenameSession,
  type McpServerConfig,
  type ModelInfo,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  alwaysAllowName,
  askUserQuestionToElicitation,
  buildSessionMetadata,
  listedModel,
  commandsUpdate,
  elicitationReplyToAnswers,
  formatRateLimitEvent,
  formatUsageResponse,
  isUnauthenticatedAccount,
  TaskPlanTracker,
  todoWriteToPlan,
  toolDiffContent,
  toolKind,
  toolLocations,
  toolMeta,
  toolResultContent,
  toolTitle,
  toPromptBlocks,
} from "./translate.ts";

/** JSON-RPC error code ACP uses for authentication required (`runner::AUTH_REQUIRED`). */
export const AUTH_REQUIRED_CODE = -32000;

export class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface RpcBridge {
  notify(method: string, params: Record<string, unknown>): void;
  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** An async iterable queue that lets us feed user prompts and mid-turn steering messages into `query()`. */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly pending: SDKUserMessage[] = [];
  private readonly waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: message, done: false });
    } else {
      this.pending.push(message);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        if (this.pending.length > 0) {
          return Promise.resolve({ value: this.pending.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface AcpMcpServer {
  name?: string;
  command?: string;
  args?: string[];
  env?: Array<{ name?: string; value?: string }> | Record<string, string>;
  url?: string;
  type?: string;
}

function convertMcpServers(raw: unknown): Record<string, McpServerConfig> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: Record<string, McpServerConfig> = {};
  for (const item of raw as AcpMcpServer[]) {
    if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name) continue;
    if (typeof item.command === "string" && item.command) {
      const env: Record<string, string> = {};
      if (Array.isArray(item.env)) {
        for (const entry of item.env) {
          if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
            env[entry.name] = entry.value;
          }
        }
      } else if (item.env && typeof item.env === "object") {
        Object.assign(env, item.env);
      }
      result[item.name] = {
        type: "stdio",
        command: item.command,
        ...(Array.isArray(item.args) ? { args: item.args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    } else if (typeof item.url === "string" && item.url) {
      result[item.name] = {
        type: item.type === "sse" ? "sse" : "http",
        url: item.url,
      };
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

interface ActiveTurn {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  cancelled: boolean;
  /** A result came while a steer still waited, so the turn goes on for it. */
  held?: boolean;
  /** Stop under way. The turn may not end before it, or the interrupt would hit the next prompt. */
  stopping?: Promise<Withdrawn>;
}

interface Withdrawn {
  /** Recallable steers Claude never read, for the host to queue. */
  unread: string[];
  /** Other steers Stop took back, which the host names to the user and does not send again. */
  dropped: string[];
}

/** How long withdrawing unread steers may keep a turn from ending. */
const RECALL_MS = 1500;

interface StreamingTool {
  id: string;
  name: string;
  inputJson: string;
}

export interface SessionStartParams {
  cwd: string;
  mcpServers?: unknown;
  resumeSessionId?: string;
  initialMode?: string;
  claudeOptions?: Record<string, unknown>;
}

const STEER_TOOL_GRACE_MS = 1_000;
const STEER_MOVE_RETRY_MS = 1_000;
const STEER_MOVE_RETRY_WINDOW_MS = 15_000;
const BACKGROUNDABLE_TOOLS = new Set(["Bash", "PowerShell", "Task", "Agent"]);

function withdrawnMeta({ unread, dropped }: Withdrawn): Record<string, unknown> {
  if (unread.length === 0 && dropped.length === 0) return {};
  return {
    _meta: { m4code: { ...(unread.length > 0 ? { unreadSteers: unread } : {}), ...(dropped.length > 0 ? { droppedSteers: dropped } : {}) } },
  };
}

/** Two results' token counts as one. */
function addUsage(a: Record<string, unknown> | undefined, b: Record<string, unknown> = {}): Record<string, unknown> {
  const sum: Record<string, unknown> = { ...b };
  for (const [key, value] of Object.entries(a ?? {})) {
    if (typeof value === "number") sum[key] = value + Number(sum[key] ?? 0);
    else if (value && typeof value === "object") sum[key] = addUsage(value as Record<string, unknown>, sum[key] as Record<string, unknown> | undefined);
  }
  return sum;
}

interface ForegroundTool {
  name: string;
  startedAt: number;
  messageId?: string;
  backgrounded: boolean;
}

export class ClaudeSession {
  public sessionId: string;
  private readonly cwd: string;
  private readonly bridge: RpcBridge;
  private readonly queue: MessageQueue;
  private readonly abortController: AbortController;
  private readonly queryRuntime: Query;
  private models: ModelInfo[] = [];
  private currentModel = "";
  private currentEffort = "high";
  private currentMode: PermissionMode;
  private activeTurn: ActiveTurn | null = null;
  private closed = false;
  /** Set once the SDK stream ends; a prompt after that would wait for a reader that is gone. */
  private readerEnded = false;

  // Per-message streaming state
  private currentMessageId: string | undefined;
  private streamedText = false;
  private streamedThinking = false;
  private readonly streamingTools = new Map<number, StreamingTool>();
  private readonly childStreams = new Map<
    string,
    {
      messageId?: string | undefined;
      streamedText: boolean;
      streamedThinking: boolean;
      streamingTools: Map<number, StreamingTool>;
    }
  >();
  private readonly toolNames = new Map<string, string>();
  /** Per-scope (`parentToolUseId ?? ""`) tracker for Claude's `TaskCreate` / `TaskUpdate` / `TaskList` tools. */
  private readonly taskTrackers = new Map<string, TaskPlanTracker>();
  /** Active non-ambient background tasks (`task_id` -> `toolCallId`) that outlive the turn's `result`. */
  private readonly backgroundTasks = new Map<string, string>();
  /** Tool call ids running in the background whose initial `tool_result` must not mark them completed. */
  private readonly backgroundToolIds = new Set<string>();
  /** Steer message uuids pushed into the active turn and not yet absorbed by Claude. */
  private readonly pendingSteers = new Set<string>();
  /** Steers of the running turn the host wants back if Claude never reads them, uuid to text. */
  private readonly recallable = new Map<string, string>();
  /** Steers Claude has not taken up yet, uuid to text. */
  private readonly unstarted = new Map<string, string>();
  /** Whether this Claude Code says what becomes of pushed messages, which older ones don't. */
  private reportsQueue = false;
  /** Usage of the turn's earlier results, when a late steer made Claude answer more than once. */
  private spent: Record<string, unknown> | undefined;
  /** Commands and subagents Claude Code registered in the foreground (`task_id` -> `toolCallId`). */
  private readonly foregroundTasks = new Map<string, string>();
  /** Assistant messageId active when the latest steer was queued; a newer messageId means Claude absorbed it. */
  private steeredAtMessageId: string | undefined;
  /** Top-level foreground tools that can be moved to the background so a steer is read sooner. */
  private readonly foregroundTools = new Map<string, ForegroundTool>();
  /** Pending delayed background-move timers keyed by toolUseId. */
  private readonly steerMoveTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private constructor(
    sessionId: string,
    cwd: string,
    bridge: RpcBridge,
    mode: PermissionMode,
    queue: MessageQueue,
    abortController: AbortController,
    queryRuntime: Query,
  ) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.bridge = bridge;
    this.currentMode = mode;
    this.queue = queue;
    this.abortController = abortController;
    this.queryRuntime = queryRuntime;
  }

  static async start(params: SessionStartParams, bridge: RpcBridge): Promise<{
    session: ClaudeSession;
    initPayload: Record<string, unknown>;
  }> {
    const claudeOpts = params.claudeOptions ?? {};
    const initialMode = (params.initialMode as PermissionMode | undefined) ?? "auto";
    const env: Record<string, string | undefined> = { ...process.env };
    if (!env.CLAUDE_CODE_THINKING_DISPLAY) {
      env.CLAUDE_CODE_THINKING_DISPLAY = "summarized";
    }
    if (!env.CLAUDE_CODE_ENTRYPOINT) {
      env.CLAUDE_CODE_ENTRYPOINT = "m4code";
    }

    const assignedSessionId = params.resumeSessionId ?? crypto.randomUUID();
    const queue = new MessageQueue();
    const abortController = new AbortController();
    const sessionRef: { current: ClaudeSession | null } = { current: null };

    const canUseTool: Options["canUseTool"] = async (toolName, input, opts): Promise<PermissionResult> => {
      const session = sessionRef.current;
      const sid = session?.sessionId ?? assignedSessionId;
      if (opts.signal.aborted) {
        return { behavior: "deny", message: "Interrupted.", toolUseID: opts.toolUseID };
      }
      if (toolName === "AskUserQuestion") {
        const elicitation = askUserQuestionToElicitation(sid, input);
        if (!elicitation) {
          return { behavior: "allow", updatedInput: input };
        }
        try {
          const reply = await bridge.request("elicitation/create", elicitation, opts.signal);
          const answers = elicitationReplyToAnswers(input, reply);
          if (!answers) {
            return { behavior: "deny", message: "The user declined to answer." };
          }
          return { behavior: "allow", updatedInput: { ...input, answers } };
        } catch (err) {
          return { behavior: "deny", message: err instanceof Error ? err.message : String(err) };
        }
      }

      const toolCallId = opts.toolUseID ?? `perm-${Date.now()}`;
      const options = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        ...(opts.suggestions && opts.suggestions.length > 0
          ? [{ optionId: "allow_always", name: alwaysAllowName(opts.suggestions), kind: "allow_always" }]
          : []),
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ];
      try {
        const reply = (await bridge.request(
          "session/request_permission",
          {
            sessionId: sid,
            toolCall: {
              toolCallId,
              title: toolTitle(toolName, input),
              kind: toolKind(toolName),
              status: "pending",
              rawInput: input,
              locations: toolLocations(toolName, input),
              content: toolDiffContent(toolName, input),
            },
            options,
          },
          opts.signal,
        )) as Record<string, unknown> | null;
        const outcome = (reply?.outcome ?? {}) as Record<string, unknown>;
        if (outcome.outcome === "selected" && outcome.optionId === "allow_once") {
          return { behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID };
        }
        if (outcome.outcome === "selected" && outcome.optionId === "allow_always") {
          return {
            behavior: "allow",
            updatedInput: input,
            ...(opts.suggestions ? { updatedPermissions: opts.suggestions } : {}),
            toolUseID: opts.toolUseID,
          };
        }
        return { behavior: "deny", message: "Permission denied by user.", toolUseID: opts.toolUseID };
      } catch (err) {
        return {
          behavior: "deny",
          message: err instanceof Error ? err.message : String(err),
          toolUseID: opts.toolUseID,
        };
      }
    };

    const mcpServers = convertMcpServers(params.mcpServers);
    const options: Options = {
      cwd: params.cwd,
      env,
      abortController,
      includePartialMessages: true,
      permissionMode: initialMode,
      allowDangerouslySkipPermissions: claudeOpts.allowDangerouslySkipPermissions !== false,
      settingSources: Array.isArray(claudeOpts.settingSources)
        ? (claudeOpts.settingSources as NonNullable<Options["settingSources"]>)
        : ["user", "project", "local"],
      persistSession: typeof claudeOpts.persistSession === "boolean" ? claudeOpts.persistSession : true,
      canUseTool,
      ...(process.env.CLAUDE_CODE_EXECUTABLE
        ? { pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE }
        : {}),
      ...(params.resumeSessionId ? { resume: params.resumeSessionId } : { sessionId: assignedSessionId }),
      ...(mcpServers ? { mcpServers } : {}),
      ...(Array.isArray(claudeOpts.allowedTools)
        ? { allowedTools: claudeOpts.allowedTools as string[] }
        : {}),
      ...(claudeOpts.settings && typeof claudeOpts.settings === "object"
        ? { settings: claudeOpts.settings as NonNullable<Options["settings"]> }
        : {}),
      ...(claudeOpts.extraArgs && typeof claudeOpts.extraArgs === "object"
        ? { extraArgs: claudeOpts.extraArgs as Record<string, string | null> }
        : {}),
      ...(Array.isArray(claudeOpts.tools) ? { tools: claudeOpts.tools as string[] } : {}),
      ...(claudeOpts.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
    };

    const queryRuntime = query({ prompt: queue, options });
    const session = new ClaudeSession(
      assignedSessionId,
      params.cwd,
      bridge,
      initialMode,
      queue,
      abortController,
      queryRuntime,
    );
    sessionRef.current = session;

    let initResult: unknown;
    let supportedModels: ModelInfo[];
    let supportedCommands: Awaited<ReturnType<Query["supportedCommands"]>>;
    try {
      initResult = await queryRuntime.initializationResult();
      const initAccount = (initResult as Record<string, unknown> | undefined)?.account;
      if (isUnauthenticatedAccount(initAccount)) {
        throw new RpcError(AUTH_REQUIRED_CODE, "Sign in to Claude Code (`claude auth login`) first.");
      }
      [supportedModels, supportedCommands] = await Promise.all([
        queryRuntime.supportedModels().catch(() => [] as ModelInfo[]),
        queryRuntime.supportedCommands().catch(() => []),
      ]);
    } catch (err) {
      session.close();
      throw err;
    }

    session.models = supportedModels;
    const initAny = initResult as Record<string, unknown> | undefined;
    if (typeof initAny?.model === "string" && initAny.model) {
      session.currentModel = initAny.model;
    } else if (supportedModels[0]?.value) {
      session.currentModel = supportedModels[0].value;
    }

    session.startReaderLoop();

    if (supportedCommands.length > 0) {
      session.emitUpdate(commandsUpdate(supportedCommands));
    }

    const meta = buildSessionMetadata(
      session.models,
      session.currentModel,
      session.currentEffort,
      session.currentMode,
    );
    return {
      session,
      initPayload: {
        sessionId: session.sessionId,
        modes: meta.modes,
        configOptions: meta.configOptions,
      },
    };
  }

  private emitUpdate(update: Record<string, unknown>): void {
    this.bridge.notify("session/update", {
      sessionId: this.sessionId,
      update,
    });
  }

  private emitSubagentUpdate(parentToolUseId: string, update: Record<string, unknown>): void {
    const existingMeta = (update._meta && typeof update._meta === "object"
      ? update._meta
      : {}) as Record<string, unknown>;
    const existingM4code = (existingMeta.m4code && typeof existingMeta.m4code === "object"
      ? existingMeta.m4code
      : {}) as Record<string, unknown>;
    this.emitUpdate({
      ...update,
      _meta: {
        ...existingMeta,
        m4code: { ...existingM4code, subagentCallId: parentToolUseId },
      },
    });
  }

  private childStream(parentToolUseId: string) {
    let state = this.childStreams.get(parentToolUseId);
    if (!state) {
      state = { streamedText: false, streamedThinking: false, streamingTools: new Map() };
      this.childStreams.set(parentToolUseId, state);
    }
    return state;
  }

  private startReaderLoop(): void {
    void (async () => {
      try {
        for await (const msg of this.queryRuntime) {
          await this.handleMessage(msg);
        }
      } catch (err) {
        this.resetTurnSteeringState();
        if (!this.closed && this.activeTurn) {
          const turn = this.activeTurn;
          this.activeTurn = null;
          turn.reject(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        this.readerEnded = true;
        this.resetTurnSteeringState();
        if (this.activeTurn) {
          const turn = this.activeTurn;
          this.activeTurn = null;
          turn.reject(new Error("Claude Code session ended unexpectedly."));
        }
        if (!this.closed) {
          this.emitUpdate({ sessionUpdate: "_m4code/session_ended" });
        }
      }
    })();
  }

  private async handleMessage(msg: SDKMessage): Promise<void> {
    // Missing from the SDK's message types. Claude Code says here what became of each message pushed to it.
    const lifecycle = msg as unknown as { type: string; command_uuid?: string; state?: string };
    if (lifecycle.type === "command_lifecycle") {
      this.reportsQueue = true;
      if (lifecycle.state !== "queued" && this.unstarted.delete(lifecycle.command_uuid ?? "")) this.noteSteersRead();
      return;
    }

    switch (msg.type) {
      case "system": {
        if (msg.subtype === "init") {
          if (typeof msg.model === "string" && msg.model) {
            this.currentModel = listedModel(this.models, msg.model, this.currentModel);
          }
          if (typeof msg.permissionMode === "string") {
            this.currentMode = msg.permissionMode as PermissionMode;
          }
        } else if (msg.subtype === "compact_boundary") {
          this.emitUpdate({ sessionUpdate: "_m4code/compacted" });
        } else if (msg.subtype === "status") {
          // Claude compacts on its own when the context fills; show it while it runs, and say why if it fails.
          if (msg.status === "compacting") {
            this.emitUpdate({ sessionUpdate: "_m4code/compacting" });
          } else if (msg.compact_result === "failed") {
            this.emitUpdate({ sessionUpdate: "_m4code/compacted", error: msg.compact_error ?? "" });
          }
        } else if (msg.subtype === "task_started") {
          if (msg.ambient === true || msg.skip_transcript === true) {
            break;
          }
          const toolCallId = msg.tool_use_id || msg.task_id;
          const hadTool = Boolean(msg.tool_use_id && this.toolNames.has(msg.tool_use_id));
          // A call still blocking the turn is registered too. It is not background until Claude Code moves it.
          if (hadTool && msg.is_backgrounded === false) {
            this.foregroundTasks.set(msg.task_id, toolCallId);
            break;
          }
          if (msg.tool_use_id) {
            this.clearForegroundTool(msg.tool_use_id);
          }
          if (hadTool) {
            this.markBackground(msg.task_id, toolCallId);
          } else {
            this.backgroundTasks.set(msg.task_id, toolCallId);
            this.backgroundToolIds.add(toolCallId);
            this.emitUpdate({
              sessionUpdate: "tool_call",
              toolCallId,
              title: msg.description || "Background task",
              kind: msg.task_type === "local_bash" ? "execute" : "think",
              status: "in_progress",
              _meta: { m4code: { background: true, taskId: msg.task_id } },
            });
          }
        } else if (msg.subtype === "task_updated") {
          const toolCallId = this.foregroundTasks.get(msg.task_id);
          if (toolCallId && msg.patch.is_backgrounded) {
            this.foregroundTasks.delete(msg.task_id);
            this.clearForegroundTool(toolCallId);
            this.markBackground(msg.task_id, toolCallId);
          }
        } else if (msg.subtype === "task_progress") {
          const toolCallId = msg.tool_use_id ?? this.backgroundTasks.get(msg.task_id);
          if (toolCallId && (this.backgroundToolIds.has(toolCallId) || this.foregroundTasks.has(msg.task_id))) {
            const summary = typeof msg.summary === "string" && msg.summary.length > 0
              ? msg.summary
              : undefined;
            this.emitUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
              ...(summary
                ? { content: [{ type: "content", content: { type: "text", text: summary } }] }
                : {}),
            });
          }
        } else if (msg.subtype === "task_notification") {
          // A call that ended in the foreground is completed by its result.
          if (this.foregroundTasks.delete(msg.task_id)) break;
          const toolCallId = msg.tool_use_id ?? this.backgroundTasks.get(msg.task_id);
          this.backgroundTasks.delete(msg.task_id);
          if (toolCallId) {
            const stillReferenced = [...this.backgroundTasks.values()].includes(toolCallId);
            if (!stillReferenced) {
              this.backgroundToolIds.delete(toolCallId);
            }
            this.emitUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: msg.status === "failed" ? "failed" : "completed",
              ...(msg.summary
                ? { content: [{ type: "content", content: { type: "text", text: msg.summary } }] }
                : {}),
            });
          }
        }
        break;
      }

      case "rate_limit_event": {
        const formatted = formatRateLimitEvent(msg.rate_limit_info);
        if (formatted) {
          this.bridge.notify("_claude/rate_limit", {
            sessionId: this.sessionId,
            ...formatted,
          });
        }
        break;
      }

      case "stream_event": {
        const parentId = msg.parent_tool_use_id;
        if (parentId) {
          this.handleChildStreamEvent(parentId, msg.event as unknown as Record<string, unknown>);
          break;
        }
        this.handleStreamEvent(msg.event as unknown as Record<string, unknown>);
        break;
      }

      case "assistant": {
        const parentId = msg.parent_tool_use_id;
        if (parentId) {
          const child = this.childStream(parentId);
          const content = (msg.message as { id?: string; content?: unknown[] })?.content;
          const messageId = (msg.message as { id?: string })?.id ?? child.messageId;
          if (Array.isArray(content)) {
            for (const raw of content) {
              if (!raw || typeof raw !== "object") continue;
              const block = raw as Record<string, unknown>;
              if (block.type === "text" && typeof block.text === "string" && !child.streamedText) {
                this.emitSubagentUpdate(parentId, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: block.text },
                  ...(messageId ? { messageId } : {}),
                });
              } else if (block.type === "thinking" && typeof block.thinking === "string" && !child.streamedThinking) {
                this.emitSubagentUpdate(parentId, {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: block.thinking },
                });
              } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
                const input = (block.input && typeof block.input === "object"
                  ? block.input
                  : {}) as Record<string, unknown>;
                this.emitToolUse(block.id, block.name, input, parentId);
              }
            }
          }
          child.streamedText = false;
          child.streamedThinking = false;
          child.streamingTools.clear();
          break;
        }
        const content = (msg.message as { id?: string; content?: unknown[] })?.content;
        const messageId = (msg.message as { id?: string })?.id ?? this.currentMessageId;
        if (Array.isArray(content)) {
          for (const raw of content) {
            if (!raw || typeof raw !== "object") continue;
            const block = raw as Record<string, unknown>;
            if (block.type === "text" && typeof block.text === "string" && !this.streamedText) {
              this.emitUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: block.text },
                ...(messageId ? { messageId } : {}),
              });
            } else if (block.type === "thinking" && typeof block.thinking === "string" && !this.streamedThinking) {
              this.emitUpdate({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: block.thinking },
              });
            } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
              const input = (block.input && typeof block.input === "object"
                ? block.input
                : {}) as Record<string, unknown>;
              this.emitToolUse(block.id, block.name, input);
            }
          }
        }
        this.streamedText = false;
        this.streamedThinking = false;
        this.streamingTools.clear();
        break;
      }

      case "user": {
        const parentId = msg.parent_tool_use_id;
        if (typeof msg.uuid === "string" && this.pendingSteers.delete(msg.uuid) && this.pendingSteers.size === 0) {
          this.steeredAtMessageId = undefined;
          this.clearSteerBackgroundMoves();
          this.assumeSteersRead();
        }
        const content = (msg.message as { content?: unknown[] })?.content;
        if (Array.isArray(content)) {
          for (const raw of content) {
            if (!raw || typeof raw !== "object") continue;
            const block = raw as Record<string, unknown>;
            if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
              const toolCallId = block.tool_use_id;
              if (!parentId) {
                this.clearForegroundTool(toolCallId);
              }
              const name = this.toolNames.get(toolCallId) ?? "";
              const isError = block.is_error === true;
              const isBackground = !parentId && this.backgroundToolIds.has(toolCallId);
              if (isError && isBackground) {
                this.backgroundToolIds.delete(toolCallId);
              }
              if (!parentId && !isBackground) {
                this.childStreams.delete(toolCallId);
              }
              const parsed = toolResultContent(block.content);
              const update: Record<string, unknown> = {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: isError ? "failed" : isBackground ? "in_progress" : "completed",
              };
              if (parsed.items.length > 0) {
                update.content = parsed.items;
              }
              if (name === "Bash" && parsed.text !== undefined) {
                update.rawOutput = { output: parsed.text };
              } else if (parsed.text !== undefined) {
                update.rawOutput = parsed.text;
              }
              if (parentId) {
                this.emitSubagentUpdate(parentId, update);
              } else {
                this.emitUpdate(update);
              }
              if (name === "TaskCreate") {
                const plan = this.taskTracker(parentId).onCreateResult(toolCallId, msg.tool_use_result, parsed.text, isError);
                if (plan) this.emitPlan(parentId, plan);
              } else if (name === "TaskUpdate") {
                const plan = this.taskTracker(parentId).onUpdateResult(toolCallId, isError);
                if (plan) this.emitPlan(parentId, plan);
              } else if (name === "TaskList") {
                const plan = this.taskTracker(parentId).onListResult(toolCallId, msg.tool_use_result, isError);
                if (plan) this.emitPlan(parentId, plan);
              }
            }
          }
        }
        break;
      }

      case "result": {
        const usageObj = msg.usage as Record<string, unknown> | undefined;
        const costUsd = typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined;

        const turn = this.activeTurn;
        // A steer that found no step left is still queued, or about to be, and Claude runs it next: the turn goes on
        // until it has. Recallable ones are withdrawn below instead.
        const late = this.reportsQueue && [...this.unstarted.keys()].some((uuid) => !this.recallable.has(uuid));
        if (turn && !turn.cancelled && !msg.is_error && late) {
          turn.held = true;
          this.spent = addUsage(this.spent, usageObj);
          break;
        }
        const stopped = await turn?.stopping;
        // Stop may have ended the turn itself.
        if (turn && this.activeTurn !== turn) break;
        const usage = addUsage(this.spent, usageObj);
        this.spent = undefined;
        this.activeTurn = null;
        this.resetTurnSteeringState();
        const unread = [...(stopped?.unread ?? []), ...(await this.recallUnread())];
        this.unstarted.clear();
        const recalled = withdrawnMeta({ unread, dropped: stopped?.dropped ?? [] });

        // Publish context usage before resolving `session/prompt` so `usage_update` lands inside the turn.
        await Promise.race([
          this.publishContextUsage(costUsd),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);

        if (!turn) break;
        if (turn.cancelled) {
          turn.resolve({ stopReason: "cancelled", ...recalled });
          break;
        }
        if (msg.is_error) {
          const errors = "errors" in msg && Array.isArray(msg.errors) ? msg.errors : [];
          const resultText = "result" in msg && typeof msg.result === "string" ? msg.result : "";
          const reason = errors.filter((e) => typeof e === "string" && e.length > 0).join("\n")
            || resultText
            || `Claude Code stopped with ${msg.subtype}`;
          turn.reject(new Error(reason));
          break;
        }
        const rawInput = Number(usage.input_tokens ?? 0);
        const cachedRead = Number(usage.cache_read_input_tokens ?? 0);
        const cachedWrite = Number(usage.cache_creation_input_tokens ?? 0);
        const outputTokens = Number(usage.output_tokens ?? 0);
        const stopReason = msg.subtype === "error_max_turns" ? "max_turn_requests" : "end_turn";
        turn.resolve({
          stopReason,
          ...recalled,
          usage: {
            inputTokens: rawInput + cachedRead + cachedWrite,
            cachedReadTokens: cachedRead,
            cachedWriteTokens: cachedWrite,
            cacheCreation: usage.cache_creation,
            outputTokens,
            ...(costUsd !== undefined ? { costUsd } : {}),
          },
        });
        break;
      }

      default:
        break;
    }
  }

  private handleStreamEvent(event: Record<string, unknown>): void {
    const type = event.type;
    if (type === "message_start") {
      const msg = event.message as { id?: string } | undefined;
      const nextMessageId = typeof msg?.id === "string" ? msg.id : undefined;
      if (this.pendingSteers.size > 0 && nextMessageId) {
        if (this.steeredAtMessageId === undefined) {
          // Steer arrived before the first assistant message began; wait for the following step.
          this.steeredAtMessageId = nextMessageId;
        } else if (nextMessageId !== this.steeredAtMessageId) {
          // Claude absorbs mid-turn steers as queued_command attachments without echoing a `user` uuid;
          // advancing to a new assistant message proves the steer was delivered.
          this.pendingSteers.clear();
          this.steeredAtMessageId = undefined;
          this.clearSteerBackgroundMoves();
          this.assumeSteersRead();
        }
      }
      this.currentMessageId = nextMessageId;
      this.streamedText = false;
      this.streamedThinking = false;
      this.streamingTools.clear();
    } else if (type === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : -1;
      const block = event.content_block as Record<string, unknown> | undefined;
      if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        this.toolNames.set(block.id, block.name);
        this.streamingTools.set(index, { id: block.id, name: block.name, inputJson: "" });
        this.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: block.id,
          title: block.name,
          kind: toolKind(block.name),
          status: "pending",
        });
      }
    } else if (type === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : -1;
      const delta = event.delta as Record<string, unknown> | undefined;
      if (!delta) return;
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        this.streamedText = true;
        this.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta.text },
          ...(this.currentMessageId ? { messageId: this.currentMessageId } : {}),
        });
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking.length > 0) {
        this.streamedThinking = true;
        this.emitUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta.thinking },
        });
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tool = this.streamingTools.get(index);
        if (tool) {
          tool.inputJson += delta.partial_json;
        }
      }
    } else if (type === "content_block_stop") {
      const index = typeof event.index === "number" ? event.index : -1;
      const tool = this.streamingTools.get(index);
      if (tool) {
        this.streamingTools.delete(index);
        try {
          const parsed = tool.inputJson ? (JSON.parse(tool.inputJson) as Record<string, unknown>) : {};
          this.emitToolUse(tool.id, tool.name, parsed);
        } catch {
          // Wait for the complete `assistant` message to deliver the parsed input.
        }
      }
    }
  }

  private handleChildStreamEvent(parentId: string, event: Record<string, unknown>): void {
    const child = this.childStream(parentId);
    const type = event.type;
    if (type === "message_start") {
      const msg = event.message as { id?: string } | undefined;
      child.messageId = typeof msg?.id === "string" ? msg.id : undefined;
      child.streamedText = false;
      child.streamedThinking = false;
      child.streamingTools.clear();
    } else if (type === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : -1;
      const block = event.content_block as Record<string, unknown> | undefined;
      if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        this.toolNames.set(block.id, block.name);
        child.streamingTools.set(index, { id: block.id, name: block.name, inputJson: "" });
        this.emitSubagentUpdate(parentId, {
          sessionUpdate: "tool_call",
          toolCallId: block.id,
          title: block.name,
          kind: toolKind(block.name),
          status: "pending",
        });
      }
    } else if (type === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : -1;
      const delta = event.delta as Record<string, unknown> | undefined;
      if (!delta) return;
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        child.streamedText = true;
        this.emitSubagentUpdate(parentId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta.text },
          ...(child.messageId ? { messageId: child.messageId } : {}),
        });
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking.length > 0) {
        child.streamedThinking = true;
        this.emitSubagentUpdate(parentId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta.thinking },
        });
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tool = child.streamingTools.get(index);
        if (tool) {
          tool.inputJson += delta.partial_json;
        }
      }
    } else if (type === "content_block_stop") {
      const index = typeof event.index === "number" ? event.index : -1;
      const tool = child.streamingTools.get(index);
      if (tool) {
        child.streamingTools.delete(index);
        try {
          const parsed = tool.inputJson ? (JSON.parse(tool.inputJson) as Record<string, unknown>) : {};
          this.emitToolUse(tool.id, tool.name, parsed, parentId);
        } catch {
          // Wait for the complete `assistant` message to deliver the parsed input.
        }
      }
    }
  }

  private emitToolUse(id: string, name: string, input: Record<string, unknown>, parentToolUseId?: string): void {
    this.toolNames.set(id, name);
    if (!parentToolUseId && input.run_in_background === true) {
      this.backgroundToolIds.add(id);
      this.clearForegroundTool(id);
    } else if (
      !parentToolUseId
      && BACKGROUNDABLE_TOOLS.has(name)
      && !this.backgroundToolIds.has(id)
      && !this.foregroundTools.has(id)
    ) {
      this.foregroundTools.set(id, {
        name,
        startedAt: Date.now(),
        ...(this.currentMessageId === undefined ? {} : { messageId: this.currentMessageId }),
        backgrounded: false,
      });
      if (this.pendingSteers.size > 0) {
        this.scheduleSteerBackgroundMoves();
      }
    }
    const locations = toolLocations(name, input);
    const diffs = toolDiffContent(name, input);
    const meta = toolMeta(name, input);
    const payload: Record<string, unknown> = {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: toolTitle(name, input),
      kind: toolKind(name),
      status: "in_progress",
      rawInput: input,
      ...(locations.length > 0 ? { locations } : {}),
      ...(diffs.length > 0 ? { content: diffs } : {}),
      ...(meta ? { _meta: meta } : {}),
    };
    if (parentToolUseId) {
      this.emitSubagentUpdate(parentToolUseId, payload);
    } else {
      this.emitUpdate(payload);
    }
    if (name === "TodoWrite") {
      const plan = todoWriteToPlan(input);
      if (plan) {
        this.taskTracker(parentToolUseId).clear();
        this.emitPlan(parentToolUseId, plan);
      }
    } else if (name === "TaskCreate") {
      this.taskTracker(parentToolUseId).onCreateInput(id, input);
    } else if (name === "TaskUpdate") {
      this.taskTracker(parentToolUseId).onUpdateInput(id, input);
    } else if (name === "TaskList") {
      this.taskTracker(parentToolUseId).onListInput(id);
    }
  }

  private taskTracker(parentToolUseId?: string | null): TaskPlanTracker {
    const key = parentToolUseId ?? "";
    let tracker = this.taskTrackers.get(key);
    if (!tracker) {
      tracker = new TaskPlanTracker();
      this.taskTrackers.set(key, tracker);
    }
    return tracker;
  }

  private emitPlan(parentToolUseId: string | null | undefined, plan: Record<string, unknown>): void {
    if (parentToolUseId) {
      this.emitSubagentUpdate(parentToolUseId, plan);
    } else {
      this.emitUpdate(plan);
    }
  }

  private markBackground(taskId: string, toolCallId: string): void {
    this.backgroundTasks.set(taskId, toolCallId);
    this.backgroundToolIds.add(toolCallId);
    this.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      _meta: { m4code: { background: true, taskId } },
    });
  }

  private async publishContextUsage(costUsd?: number): Promise<void> {
    try {
      const ctx = await this.queryRuntime.getContextUsage({ detail: "summary" });
      const size = ctx.isAutoCompactEnabled && ctx.autoCompactThreshold && ctx.autoCompactThreshold > 0
        ? ctx.autoCompactThreshold
        : ctx.maxTokens;
      if (size > 0) {
        this.emitUpdate({
          sessionUpdate: "usage_update",
          used: ctx.totalTokens,
          size,
          ...(costUsd !== undefined ? { cost: { amount: costUsd, currency: "USD" } } : {}),
        });
      } else if (costUsd !== undefined) {
        this.emitUpdate({
          sessionUpdate: "usage_update",
          cost: { amount: costUsd, currency: "USD" },
        });
      }
      this.bridge.notify("_claude/context_usage", {
        sessionId: this.sessionId,
        totalTokens: ctx.totalTokens,
        maxTokens: ctx.maxTokens,
        autoCompactThreshold: ctx.autoCompactThreshold ?? null,
        isAutoCompactEnabled: ctx.isAutoCompactEnabled,
      });
    } catch {
      if (costUsd !== undefined) {
        this.emitUpdate({
          sessionUpdate: "usage_update",
          cost: { amount: costUsd, currency: "USD" },
        });
      }
    }
  }

  async prompt(acpPrompt: unknown): Promise<Record<string, unknown>> {
    if (this.activeTurn) {
      throw new Error("A turn is already in progress.");
    }
    if (this.readerEnded) {
      throw new Error("Claude Code session ended unexpectedly. Send the message again to start a new session.");
    }
    const content = toPromptBlocks(acpPrompt);
    const userMessage: SDKUserMessage = {
      type: "user",
      message: {
        role: "user",
        content: content.length > 0 ? content : [{ type: "text", text: "" }],
      },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      // Claude Code reports on messages with an id, which tells early whether it reports at all.
      uuid: crypto.randomUUID(),
    };
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.activeTurn = { resolve, reject, cancelled: false };
    });
    this.queue.push(userMessage);
    return promise;
  }

  async steer(acpPrompt: unknown, recall = false): Promise<Record<string, unknown>> {
    if (!this.activeTurn || this.activeTurn.cancelled) {
      throw new Error("No turn is running to steer.");
    }
    const content = toPromptBlocks(acpPrompt);
    if (content.length === 0) {
      return {};
    }
    const uuid = crypto.randomUUID();
    const firstText = content.find((b) => b.type === "text")?.text ?? "";
    // Claude holds slash-prefixed prompts for a separate turn even at "next" priority.
    // A second slash in the first word identifies a path, so send it literally.
    const isPathPrompt = /^\/[^\s/]*\//u.test(firstText);
    const userMessage: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      // Claude reads it at its next step. Never "now": that ends the turn, killing calls in flight and refusing
      // queued ones in the words of a user's rejection.
      priority: "next",
      origin: { kind: "human" },
      uuid,
      ...(isPathPrompt ? { client_composed: true as const } : {}),
    };
    this.pendingSteers.add(uuid);
    this.unstarted.set(uuid, firstText);
    if (recall) this.recallable.set(uuid, firstText);
    this.steeredAtMessageId = this.currentMessageId;
    this.queue.push(userMessage);
    this.scheduleSteerBackgroundMoves();
    return { outcome: "injected" };
  }

  private hasLaterForegroundToolInBatch(toolUseId: string): boolean {
    const target = this.foregroundTools.get(toolUseId);
    if (!target?.messageId) return false;
    let seen = false;
    for (const [id, tool] of this.foregroundTools) {
      if (id === toolUseId) {
        seen = true;
        continue;
      }
      if (seen && tool.messageId === target.messageId && !tool.backgrounded) {
        return true;
      }
    }
    return false;
  }

  private clearForegroundTool(toolUseId: string): void {
    this.foregroundTools.delete(toolUseId);
    const timer = this.steerMoveTimers.get(toolUseId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.steerMoveTimers.delete(toolUseId);
    }
  }

  private clearSteerBackgroundMoves(): void {
    for (const timer of this.steerMoveTimers.values()) {
      clearTimeout(timer);
    }
    this.steerMoveTimers.clear();
  }

  private resetTurnSteeringState(): void {
    this.pendingSteers.clear();
    this.steeredAtMessageId = undefined;
    this.foregroundTools.clear();
    this.clearSteerBackgroundMoves();
  }

  /**
   * Move blocking foreground Bash/PowerShell/Task/Agent tools to the background after a short grace period
   * so Claude reads a pending steer without waiting for a long command to finish (matching t3code).
   */
  private scheduleSteerBackgroundMoves(): void {
    if (this.pendingSteers.size === 0 || !this.activeTurn || this.activeTurn.cancelled || this.closed) {
      return;
    }
    const now = Date.now();
    for (const [toolUseId, tool] of this.foregroundTools) {
      if (tool.backgrounded || this.steerMoveTimers.has(toolUseId)) {
        continue;
      }
      const initialDelay = Math.max(0, tool.startedAt + STEER_TOOL_GRACE_MS - now);
      const deadline = now + initialDelay + STEER_MOVE_RETRY_WINDOW_MS;
      const attempt = async () => {
        this.steerMoveTimers.delete(toolUseId);
        const current = this.foregroundTools.get(toolUseId);
        if (
          this.pendingSteers.size === 0
          || !this.activeTurn
          || this.activeTurn.cancelled
          || this.closed
          || !current
          || current.backgrounded
          || this.hasLaterForegroundToolInBatch(toolUseId)
        ) {
          return;
        }
        try {
          // False until Claude Code has registered the call, about two seconds in. Never ask without the id:
          // that answers true even when it moved nothing, which would end the retries.
          if (await this.queryRuntime.backgroundTasks(toolUseId)) {
            current.backgrounded = true;
            return;
          }
        } catch {
          return;
        }
        if (
          Date.now() < deadline
          && this.pendingSteers.size > 0
          && this.activeTurn
          && !this.activeTurn.cancelled
          && !this.closed
          && this.foregroundTools.get(toolUseId) === current
          && !current.backgrounded
        ) {
          this.steerMoveTimers.set(toolUseId, setTimeout(() => void attempt(), STEER_MOVE_RETRY_MS));
        }
      };
      this.steerMoveTimers.set(toolUseId, setTimeout(() => void attempt(), initialDelay));
    }
  }

  /**
   * Withdraw the recallable steers still waiting in Claude's queue, and name them. One Claude already took, into this
   * turn or the next, cannot be withdrawn, so the host does not send it again.
   */
  private recallUnread(): Promise<string[]> {
    const sent = [...this.recallable];
    this.recallable.clear();
    return this.withdrawAll(sent);
  }

  /** Withdraw these steers and name those that could be. */
  private async withdrawAll(sent: ReadonlyArray<readonly [string, string]>): Promise<string[]> {
    const withdrawn = await Promise.all(
      sent.map(async ([uuid, text]) => {
        if (!(await this.withdraw(uuid))) return null;
        this.unstarted.delete(uuid);
        return text;
      }),
    );
    return withdrawn.filter((text) => text !== null);
  }

  /** Take a message back out of Claude's queue. False when Claude already has it. */
  private withdraw(uuid: string): Promise<boolean> {
    const runtime = this.queryRuntime as Query & { cancelAsyncMessage(uuid: string): Promise<boolean> };
    return Promise.race([
      runtime.cancelAsyncMessage(uuid),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), RECALL_MS)),
    ]).catch(() => false);
  }

  private noteSteersRead(): void {
    if (this.unstarted.size === 0) this.emitUpdate({ sessionUpdate: "_m4code/steers_read" });
  }

  /** For a Claude Code that reports no queue: its next step is the only sign it read what was steered. */
  private assumeSteersRead(): void {
    if (this.reportsQueue) return;
    this.unstarted.clear();
    this.noteSteersRead();
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      await this.stop();
      return;
    }
    if (turn.stopping) {
      await turn.stopping;
      return;
    }
    turn.cancelled = true;
    turn.stopping = this.stop();
    const stopped = await turn.stopping;
    // A held turn whose every waiting steer was taken back has no result left to end it.
    if (turn.held && this.activeTurn === turn && this.unstarted.size === 0) {
      this.activeTurn = null;
      this.spent = undefined;
      turn.resolve({ stopReason: "cancelled", ...withdrawnMeta(stopped) });
    }
  }

  private async stop(): Promise<Withdrawn> {
    // Before the interrupt, which leaves queued messages to run.
    const sent = [...this.unstarted].filter(([uuid]) => !this.recallable.has(uuid));
    const [unread, dropped] = await Promise.all([this.recallUnread(), this.withdrawAll(sent)]);
    this.resetTurnSteeringState();
    this.backgroundTasks.clear();
    this.backgroundToolIds.clear();
    await this.queryRuntime.interrupt();
    return { unread, dropped };
  }

  async setConfigOption(configId: string, value: string): Promise<Record<string, unknown>> {
    if (configId === "model") {
      await this.queryRuntime.setModel(value);
      this.currentModel = value;
    } else if (configId === "thought_level") {
      await this.queryRuntime.applyFlagSettings({ effortLevel: value as never });
      this.currentEffort = value;
    } else if (configId === "mode") {
      return this.setMode(value);
    }
    const meta = buildSessionMetadata(
      this.models,
      this.currentModel,
      this.currentEffort,
      this.currentMode,
    );
    return { configOptions: meta.configOptions };
  }

  async setMode(modeId: string): Promise<Record<string, unknown>> {
    const res = await this.queryRuntime.setPermissionMode(modeId as PermissionMode);
    this.currentMode = (res?.mode ?? modeId) as PermissionMode;
    this.emitUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: this.currentMode,
    });
    const meta = buildSessionMetadata(
      this.models,
      this.currentModel,
      this.currentEffort,
      this.currentMode,
    );
    return { modes: meta.modes, configOptions: meta.configOptions };
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    await this.queryRuntime.applyFlagSettings(settings as never);
  }

  async rename(title: string): Promise<void> {
    if (!this.sessionId || !title.trim()) return;
    await sdkRenameSession(this.sessionId, title.trim(), { dir: this.cwd });
  }

  async getUsage(): Promise<Record<string, unknown>> {
    const usage = await this.queryRuntime.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
      skipBehaviors: true,
    });
    return formatUsageResponse(usage);
  }

  async getContextUsage(): Promise<Record<string, unknown>> {
    const ctx = await this.queryRuntime.getContextUsage({ detail: "summary" });
    return {
      totalTokens: ctx.totalTokens,
      maxTokens: ctx.maxTokens,
      autoCompactThreshold: ctx.autoCompactThreshold ?? null,
      isAutoCompactEnabled: ctx.isAutoCompactEnabled,
    };
  }

  close(): void {
    this.closed = true;
    this.resetTurnSteeringState();
    this.queue.close();
    this.abortController.abort();
    try {
      this.queryRuntime.close();
    } catch {
      // Ignore shutdown errors.
    }
  }
}
