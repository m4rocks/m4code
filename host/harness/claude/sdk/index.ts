import { createInterface } from "node:readline";
import { ClaudeSession, RpcError, type RpcBridge } from "./session.ts";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/** A parameter that has to be a string; anything else reads as not given. */
const word = (value: unknown): string => (typeof value === "string" ? value : "");

class StdioServer implements RpcBridge {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly sessions = new Map<string, ClaudeSession>();

  private write(message: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Interrupted."));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          reject(new Error("Interrupted."));
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  start(): void {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }
      void this.handleMessage(msg);
    });
    rl.on("close", () => {
      for (const session of this.sessions.values()) {
        session.close();
      }
      this.sessions.clear();
      process.exit(0);
    });
  }

  private async handleMessage(msg: JsonRpcMessage): Promise<void> {
    // Response to an outgoing request (permission / elicitation)
    if (!msg.method && msg.id !== undefined && msg.id !== null) {
      const entry = this.pending.get(Number(msg.id));
      if (!entry) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? "RPC error"));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (!msg.method) return;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const id = msg.id;

    try {
      const result = await this.dispatch(msg.method, params);
      if (id !== undefined && id !== null) {
        this.write({ jsonrpc: "2.0", id, result: result ?? {} });
      }
    } catch (err) {
      if (id !== undefined && id !== null) {
        const code = err instanceof RpcError ? err.code : -32001;
        const message = err instanceof Error ? err.message : String(err);
        this.write({
          jsonrpc: "2.0",
          id,
          error: { code, message },
        });
      }
    }
  }

  private session(params: Record<string, unknown>): ClaudeSession {
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    const found = this.sessions.get(sid);
    if (!found) {
      throw new Error(`Unknown session: ${sid}`);
    }
    return found;
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "m4code-claude-sdk", version: "1.0.0" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, embeddedContext: true },
            sessionCapabilities: { resume: {} },
            _meta: { sessionOptions: true },
          },
        };

      case "session/new":
      case "session/load":
      case "session/resume": {
        const meta = (params._meta ?? {}) as Record<string, unknown>;
        const claudeMeta = (meta.claudeCode ?? {}) as Record<string, unknown>;
        const claudeOptions = (claudeMeta.options ?? {}) as Record<string, unknown>;
        const sessionOptions = (meta.sessionOptions ?? {}) as Record<string, unknown>;
        const initialMode = typeof sessionOptions.mode === "string" ? sessionOptions.mode : undefined;
        const resumeSessionId =
          method !== "session/new" && typeof params.sessionId === "string" && params.sessionId
            ? params.sessionId
            : undefined;
        const { session, initPayload } = await ClaudeSession.start(
          {
            cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
            mcpServers: params.mcpServers,
            ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
            ...(initialMode === undefined ? {} : { initialMode }),
            claudeOptions,
          },
          this,
        );
        this.sessions.set(session.sessionId, session);
        return initPayload;
      }

      case "session/prompt":
        return this.session(params).prompt(params.prompt);

      case "_session/steering":
        return this.session(params).steer(params.prompt, (params._meta as { steering?: { recallUnread?: unknown } } | undefined)?.steering?.recallUnread === true);

      case "session/cancel":
        await this.session(params).cancel();
        return {};

      case "session/set_config_option":
        return this.session(params).setConfigOption(
          word(params.configId),
          word(params.value),
        );

      case "session/set_mode":
        return this.session(params).setMode(word(params.modeId));

      case "_claude/rename_session":
        await this.session(params).rename(word(params.title));
        return {};

      case "_claude/apply_flag_settings":
        await this.session(params).applyFlagSettings(
          (params.settings && typeof params.settings === "object"
            ? params.settings
            : {}) as Record<string, unknown>,
        );
        return {};

      case "_claude/get_usage":
        return this.session(params).getUsage();

      case "_claude/get_context_usage":
        return this.session(params).getContextUsage();

      default:
        throw new Error(`Unsupported method: ${method}`);
    }
  }
}

new StdioServer().start();
