import type {
  ModelInfo,
  PermissionMode,
  PermissionUpdate,
  PermissionUpdateDestination,
  SDKControlGetUsageResponse,
  SDKRateLimitInfo,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";

export interface AcpPromptBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: {
    uri?: string;
    text?: string;
    mimeType?: string;
    blob?: string;
  };
}

export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: {
        type: "base64";
        media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
        data: string;
      };
    };

const SUPPORTED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

/** Convert ACP `prompt` content blocks into Anthropic SDK message content blocks. */
export function toPromptBlocks(prompt: unknown): AnthropicContentBlock[] {
  if (typeof prompt === "string") {
    return prompt.length > 0 ? [{ type: "text", text: prompt }] : [];
  }
  if (!Array.isArray(prompt)) return [];
  const blocks: AnthropicContentBlock[] = [];
  for (const raw of prompt as AcpPromptBlock[]) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.type === "text" && typeof raw.text === "string" && raw.text.length > 0) {
      blocks.push({ type: "text", text: raw.text });
    } else if (raw.type === "image" && typeof raw.data === "string" && raw.data.length > 0) {
      const mime = typeof raw.mimeType === "string" && SUPPORTED_IMAGE_TYPES.has(raw.mimeType)
        ? (raw.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp")
        : "image/png";
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: mime, data: raw.data },
      });
    } else if (raw.type === "resource" && raw.resource) {
      if (typeof raw.resource.text === "string") {
        const header = raw.resource.uri ? `[${raw.resource.uri}]\n` : "";
        blocks.push({ type: "text", text: `${header}${raw.resource.text}` });
      }
    } else if (raw.type === "resource_link" && typeof raw.uri === "string") {
      blocks.push({ type: "text", text: raw.name ? `${raw.name} (${raw.uri})` : raw.uri });
    }
  }
  return blocks;
}

/** Map a Claude Code tool name to m4code's ACP tool kind. */
export function toolKind(name: string): string {
  switch (name) {
    case "Read":
    case "LS":
    case "ListMcpResourcesTool":
    case "ReadMcpResourceTool":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    case "Bash":
    case "KillShell":
      return "execute";
    case "Glob":
    case "Grep":
    case "ToolSearch":
      return "search";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    case "EnterPlanMode":
    case "ExitPlanMode":
      return "switch_mode";
    case "Agent":
    case "Task":
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return "think";
    default:
      return "other";
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function shortLine(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const SCOPES: Record<PermissionUpdateDestination, string> = {
  session: "for this session",
  cliArg: "for this session",
  localSettings: "in this project",
  projectSettings: "in this project, for everyone",
  userSettings: "in every project",
};

/**
 * What "Always allow" would allow, spelled out: `Always allow commands starting with git push in this project`. Anything here that
 * is not plainly an added allowance keeps the bare name rather than describe it wrongly.
 */
export function alwaysAllowName(suggestions: readonly PermissionUpdate[]): string {
  const parts: string[] = [];
  for (const update of suggestions) {
    const scope = SCOPES[update.destination];
    if (scope === undefined) return "Always allow";
    if (update.type === "addRules" && update.behavior === "allow" && update.rules.length > 0) {
      const prefixes = update.rules.map((rule) => rule.toolName === "Bash" ? /^([^*]+):\*$/.exec(rule.ruleContent ?? "")?.[1] : undefined);
      const rules = prefixes.every((prefix) => prefix !== undefined)
        ? `commands starting with ${prefixes.join(" or ")}`
        : update.rules.map((rule) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName).join(", ");
      parts.push(`${rules} ${scope}`);
    } else if (update.type === "addDirectories" && update.directories.length > 0) {
      parts.push(`access to ${update.directories.join(", ")} ${scope}`);
    } else if (update.type === "setMode" && update.mode === "acceptEdits") {
      parts.push(`file edits ${scope}`);
    } else {
      return "Always allow";
    }
  }
  return parts.length === 0 ? "Always allow" : `Always allow ${parts.join(" and ")}`;
}

/** Human-readable tool title for m4code's timeline. */
export function toolTitle(name: string, input: Record<string, unknown> | undefined): string {
  if (!input) return name;
  const path = asString(input.file_path) ?? asString(input.notebook_path) ?? asString(input.path);
  switch (name) {
    case "Read":
      return path ? `Read ${path}` : "Read";
    case "Edit":
    case "MultiEdit":
      return path ? `Edit ${path}` : name;
    case "Write":
      return path ? `Write ${path}` : "Write";
    case "NotebookEdit":
      return path ? `Edit ${path}` : "NotebookEdit";
    case "Bash": {
      const desc = asString(input.description);
      if (desc) return shortLine(desc);
      const cmd = asString(input.command);
      return cmd ? shortLine(cmd) : "Bash";
    }
    case "Glob": {
      const pattern = asString(input.pattern);
      return pattern ? `Glob ${shortLine(pattern)}` : "Glob";
    }
    case "Grep": {
      const pattern = asString(input.pattern);
      return pattern ? `Grep ${shortLine(pattern)}` : "Grep";
    }
    case "WebFetch": {
      const url = asString(input.url);
      return url ? `Fetch ${shortLine(url)}` : "WebFetch";
    }
    case "WebSearch": {
      const q = asString(input.query);
      return q ? `Search ${shortLine(q)}` : "WebSearch";
    }
    case "Agent":
    case "Task": {
      const desc = asString(input.description);
      return desc ? shortLine(desc) : name;
    }
    default:
      return name;
  }
}

/** Extract file locations for m4code's timeline badges and jump-to-file. */
export function toolLocations(
  name: string,
  input: Record<string, unknown> | undefined,
): Array<{ path: string; line?: number }> {
  if (!input) return [];
  const path = asString(input.file_path) ?? asString(input.notebook_path);
  if (!path) return [];
  const line = asNumber(input.offset) ?? asNumber(input.line);
  if (name === "Read" || name === "Edit" || name === "MultiEdit" || name === "Write" || name === "NotebookEdit") {
    return [line !== undefined ? { path, line } : { path }];
  }
  return [];
}

/** Extract diff content from Edit / Write inputs so m4code renders inline diffs. */
export function toolDiffContent(
  name: string,
  input: Record<string, unknown> | undefined,
): Array<Record<string, unknown>> {
  if (!input) return [];
  const path = asString(input.file_path);
  if (!path) return [];
  if (name === "Edit" && typeof input.new_string === "string") {
    return [
      {
        type: "diff",
        path,
        oldText: typeof input.old_string === "string" ? input.old_string : null,
        newText: input.new_string,
      },
    ];
  }
  if (name === "Write" && typeof input.content === "string") {
    return [
      {
        type: "diff",
        path,
        oldText: null,
        newText: input.content,
      },
    ];
  }
  return [];
}

/** Build the `_meta` object for a tool call update. */
export function toolMeta(
  name: string,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      meta.claudeCode = { mcp: { server: rest.slice(0, sep), tool: rest.slice(sep + 2) } };
    }
  }
  if ((name === "Agent" || name === "Task") && input) {
    const m4code: Record<string, unknown> = {};
    if (typeof input.subagent_type === "string" && input.subagent_type.length > 0) {
      m4code.subagent = input.subagent_type;
    }
    if (input.run_in_background === true) {
      m4code.background = true;
    }
    if (Object.keys(m4code).length > 0) {
      meta.m4code = m4code;
    }
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** Extract plain text and image blocks from a Claude `tool_result` content field. */
export function toolResultContent(content: unknown): {
  text: string | undefined;
  items: Array<Record<string, unknown>>;
} {
  if (typeof content === "string") {
    return {
      text: content,
      items: content.length > 0 ? [{ type: "content", content: { type: "text", text: content } }] : [],
    };
  }
  if (!Array.isArray(content)) {
    return { text: undefined, items: [] };
  }
  const texts: string[] = [];
  const items: Array<Record<string, unknown>> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
      items.push({ type: "content", content: { type: "text", text: b.text } });
    } else if (b.type === "image" && b.source && typeof b.source === "object") {
      const src = b.source as Record<string, unknown>;
      if (typeof src.data === "string" && typeof src.media_type === "string") {
        items.push({
          type: "content",
          content: { type: "image", mimeType: src.media_type, data: src.data },
        });
      }
    }
  }
  return {
    text: texts.length > 0 ? texts.join("\n") : undefined,
    items,
  };
}

/** Translate Claude's `TodoWrite` tool input into an ACP `plan` update. */
export function todoWriteToPlan(input: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!input || !Array.isArray(input.todos)) return null;
  const entries: Array<{ content: string; status: string }> = [];
  for (const item of input.todos) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const content = asString(row.content);
    const status = asString(row.status) ?? "pending";
    if (content) {
      entries.push({ content, status });
    }
  }
  return { sessionUpdate: "plan", entries };
}

const VALID_TASK_STATUSES = new Set(["pending", "in_progress", "completed"]);

type TaskEntry = { content: string; status: string };

function sameTaskList(a: readonly TaskEntry[], b: readonly TaskEntry[]): boolean {
  return a.length === b.length && a.every((item, i) => item.content === b[i]?.content && item.status === b[i]?.status);
}

/**
 * Tracks Claude Code's `TaskCreate` / `TaskUpdate` / `TaskList` calls in one scope and emits ACP `plan` updates.
 * Separate instances (keyed by `parentToolUseId`) keep subagent tasks from clobbering the main session's checklist.
 * Operations apply only when their `tool_result` succeeds, and `clear()` invalidates any in-flight operations.
 */
export class TaskPlanTracker {
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly pendingCreates = new Map<string, string>();
  private readonly pendingUpdates = new Map<string, Record<string, unknown>>();
  private readonly pendingLists = new Set<string>();

  onCreateInput(toolCallId: string, input: Record<string, unknown> | undefined): void {
    const subject = input ? asString(input.subject) : undefined;
    if (subject) this.pendingCreates.set(toolCallId, subject);
  }

  onCreateResult(
    toolCallId: string,
    toolUseResult: unknown,
    resultText: string | undefined,
    isError: boolean,
  ): Record<string, unknown> | null {
    const hadPending = this.pendingCreates.has(toolCallId);
    const fallbackSubject = this.pendingCreates.get(toolCallId);
    this.pendingCreates.delete(toolCallId);
    if (!hadPending || isError) return null;
    const structured =
      toolUseResult && typeof toolUseResult === "object"
        ? (toolUseResult as { task?: { id?: unknown; subject?: unknown } }).task
        : undefined;
    const id =
      asString(structured?.id)
      ?? (resultText ? /Task\s+#([^\s:]+)/i.exec(resultText)?.[1] : undefined);
    const content = asString(structured?.subject) ?? fallbackSubject;
    if (!id || !content) return null;
    const before = [...this.tasks.values()];
    const existing = this.tasks.get(id);
    this.tasks.set(id, { content, status: existing?.status ?? "pending" });
    return this.planIfChanged(before);
  }

  onUpdateInput(toolCallId: string, input: Record<string, unknown> | undefined): void {
    if (input && asString(input.taskId)) this.pendingUpdates.set(toolCallId, input);
  }

  onUpdateResult(toolCallId: string, isError: boolean): Record<string, unknown> | null {
    const input = this.pendingUpdates.get(toolCallId);
    this.pendingUpdates.delete(toolCallId);
    if (!input || isError) return null;
    const id = asString(input.taskId);
    if (!id) return null;
    const status = asString(input.status);
    const before = [...this.tasks.values()];
    if (status === "deleted") {
      if (!this.tasks.delete(id)) return null;
      return this.planIfChanged(before);
    }
    const existing = this.tasks.get(id);
    const content = asString(input.subject) ?? existing?.content;
    const nextStatus = status && VALID_TASK_STATUSES.has(status) ? status : (existing?.status ?? "pending");
    if (!content) return null;
    this.tasks.set(id, { content, status: nextStatus });
    return this.planIfChanged(before);
  }

  onListInput(toolCallId: string): void {
    this.pendingLists.add(toolCallId);
  }

  onListResult(toolCallId: string, toolUseResult: unknown, isError: boolean): Record<string, unknown> | null {
    const hadPending = this.pendingLists.delete(toolCallId);
    if (!hadPending || isError || !toolUseResult || typeof toolUseResult !== "object") return null;
    const rawTasks = (toolUseResult as { tasks?: unknown }).tasks;
    if (!Array.isArray(rawTasks)) return null;
    const next = new Map<string, TaskEntry>();
    for (const item of rawTasks) {
      if (!item || typeof item !== "object") return null;
      const row = item as Record<string, unknown>;
      const id = asString(row.id);
      const content = asString(row.subject);
      if (!id || !content) return null;
      const rawStatus = asString(row.status);
      const status = rawStatus && VALID_TASK_STATUSES.has(rawStatus) ? rawStatus : "pending";
      next.set(id, { content, status });
    }
    const before = [...this.tasks.values()];
    this.tasks.clear();
    for (const [id, entry] of next) this.tasks.set(id, entry);
    return this.planIfChanged(before);
  }

  clear(): void {
    this.tasks.clear();
    this.pendingCreates.clear();
    this.pendingUpdates.clear();
    this.pendingLists.clear();
  }

  private planIfChanged(before: readonly TaskEntry[]): Record<string, unknown> | null {
    const after = [...this.tasks.values()];
    if (sameTaskList(before, after)) return null;
    return {
      sessionUpdate: "plan",
      entries: after,
    };
  }
}

export interface AskUserQuestionItem {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** Convert Claude's `AskUserQuestion` tool input into ACP `elicitation/create` params. */
export function askUserQuestionToElicitation(
  sessionId: string,
  input: Record<string, unknown>,
): Record<string, unknown> | null {
  const questions = Array.isArray(input.questions) ? (input.questions as AskUserQuestionItem[]) : [];
  if (questions.length === 0) return null;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  questions.forEach((q, idx) => {
    if (!q || typeof q.question !== "string") return;
    const key = `q_${idx}`;
    const opts = Array.isArray(q.options) ? q.options.filter((o) => o && typeof o.label === "string") : [];
    if (opts.length > 0) {
      const titled = opts.map((o) => ({
        const: o.label,
        title: o.label,
        ...(o.description ? { description: o.description } : {}),
      }));
      if (q.multiSelect) {
        properties[key] = {
          type: "array",
          title: q.question,
          items: { anyOf: titled },
        };
      } else {
        properties[key] = {
          type: "string",
          title: q.question,
          oneOf: titled,
        };
      }
      properties[`${key}_other`] = {
        type: "string",
        title: "Other",
        _meta: { claude: { role: "user_note", questionId: key } },
      };
    } else {
      properties[key] = {
        type: "string",
        title: q.question,
      };
    }
    required.push(key);
  });
  if (Object.keys(properties).length === 0) return null;
  const firstQuestion = questions[0]?.question ?? "Claude has a question";
  return {
    sessionId,
    mode: "form",
    message: questions.length === 1 ? firstQuestion : "Claude has questions",
    requestedSchema: {
      type: "object",
      properties,
      required,
    },
  };
}

/** Convert m4code's `elicitation/create` response back into Claude's `AskUserQuestion` `answers` map. */
export function elicitationReplyToAnswers(
  input: Record<string, unknown>,
  reply: unknown,
): Record<string, string> | null {
  if (!reply || typeof reply !== "object") return null;
  const res = reply as Record<string, unknown>;
  if (res.action !== "accept" || !res.content || typeof res.content !== "object") {
    return null;
  }
  const content = res.content as Record<string, unknown>;
  const questions = Array.isArray(input.questions) ? (input.questions as AskUserQuestionItem[]) : [];
  const answers: Record<string, string> = {};
  questions.forEach((q, idx) => {
    if (!q || typeof q.question !== "string") return;
    const key = `q_${idx}`;
    const raw = content[key];
    const otherRaw = content[`${key}_other`];
    const other = typeof otherRaw === "string" && otherRaw.trim().length > 0 ? otherRaw.trim() : null;
    if (q.multiSelect) {
      const values = Array.isArray(raw) ? raw.map(String) : [];
      if (other !== null) values.push(other);
      if (Array.isArray(raw) || other !== null) {
        answers[q.question] = values.join(", ");
        return;
      }
    }
    if (!q.multiSelect && other !== null) {
      answers[q.question] = other;
    } else if (typeof raw === "string") {
      answers[q.question] = raw;
    } else if (Array.isArray(raw)) {
      answers[q.question] = raw.map(String).join(", ");
    } else if (typeof raw === "boolean" || typeof raw === "number") {
      answers[q.question] = String(raw);
    }
  });
  return answers;
}

export const PERMISSION_MODES: Array<{ id: PermissionMode; name: string }> = [
  { id: "plan", name: "Plan" },
  { id: "default", name: "Ask" },
  { id: "acceptEdits", name: "Accept edits" },
  { id: "auto", name: "Auto" },
  { id: "bypassPermissions", name: "Full access" },
];

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * The entry of `models` that stands for `model`. Claude reports the wire id it resolved to (`claude-opus-5-6`) while the
 * list offers aliases (`opus`), and only a listed value has a name. The alias in use stays when it covers the id; the
 * unnamed `default` entry comes last, as it often resolves to the same id as a named one.
 */
export function listedModel(models: ModelInfo[], model: string, current = ""): string {
  if (models.some((m) => m.value === model)) return model;
  const covering = models.filter((m) => m.resolvedModel === model);
  const listed = covering.find((m) => m.value === current) ?? covering.find((m) => m.value !== "default") ?? covering[0];
  return listed?.value ?? model;
}

/** Build ACP `modes` + `configOptions` payloads from Claude SDK metadata. */
export function buildSessionMetadata(
  models: ModelInfo[],
  currentModel: string,
  currentEffort: string,
  currentMode: string,
): {
  modes: { currentModeId: string; availableModes: Array<{ id: string; name: string }> };
  configOptions: Array<Record<string, unknown>>;
} {
  const modelChoices = models.map((m) => ({
    value: m.value,
    name: m.displayName || m.value,
  }));
  const activeModel = listedModel(models, currentModel || modelChoices[0]?.value || "");
  const activeModelInfo = models.find((m) => m.value === activeModel);
  const effortValues = activeModelInfo?.supportedEffortLevels?.length
    ? activeModelInfo.supportedEffortLevels
    : ["low", "medium", "high", "max"];
  const effortChoices = effortValues.map((level) => ({
    value: level,
    name: EFFORT_LABELS[level] ?? level,
  }));
  const activeEffort = currentEffort && effortValues.includes(currentEffort as never)
    ? currentEffort
    : effortValues.includes("high" as never)
      ? "high"
      : effortValues[0] ?? "high";

  const modes = {
    currentModeId: currentMode || "auto",
    availableModes: PERMISSION_MODES,
  };
  const configOptions: Array<Record<string, unknown>> = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: activeModel,
      options: modelChoices,
    },
    {
      id: "thought_level",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: activeEffort,
      options: effortChoices,
    },
    {
      id: "mode",
      name: "Permissions",
      category: "mode",
      type: "select",
      currentValue: modes.currentModeId,
      options: PERMISSION_MODES.map((m) => ({ value: m.id, name: m.name })),
    },
  ];
  return { modes, configOptions };
}

/** Translate SDK `SlashCommand[]` into ACP `available_commands_update`. */
export function commandsUpdate(commands: SlashCommand[]): Record<string, unknown> {
  return {
    sessionUpdate: "available_commands_update",
    availableCommands: commands.map((c) => ({
      name: c.name,
      description: c.description || "",
    })),
  };
}

/** Normalize an SDK `rate_limit_event` payload for m4code's `_claude/rate_limit` notification. */
export function formatRateLimitEvent(info: SDKRateLimitInfo): Record<string, unknown> | null {
  if (!info || typeof info !== "object") return null;
  const kind = info.rateLimitType;
  if (kind !== "five_hour" && kind !== "seven_day") return null;
  return {
    kind,
    status: info.status,
    utilization: typeof info.utilization === "number" ? info.utilization : null,
    resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : null,
  };
}

/** Normalize `get_usage` response into m4code's `{ fiveHour, sevenDay }` payload. */
export function formatUsageResponse(response: SDKControlGetUsageResponse): {
  fiveHour: { utilization: number; resetsAt: string | null } | null;
  sevenDay: { utilization: number; resetsAt: string | null } | null;
} {
  const rl = response.rate_limits;
  const pick = (
    bucket: { utilization?: number | null; resets_at?: string | null } | null | undefined,
  ): { utilization: number; resetsAt: string | null } | null => {
    if (!bucket || typeof bucket.utilization !== "number" || !Number.isFinite(bucket.utilization)) {
      return null;
    }
    return {
      utilization: bucket.utilization,
      resetsAt: typeof bucket.resets_at === "string" ? bucket.resets_at : null,
    };
  };
  return {
    fiveHour: pick(rl?.five_hour),
    sevenDay: pick(rl?.seven_day),
  };
}

/**
 * Whether `initializationResult().account` reports a signed-out first-party Claude Code CLI.
 * Third-party providers (Bedrock, Vertex, Foundry, enterprise gateways) authenticate externally and leave these empty.
 */
export function isUnauthenticatedAccount(account: unknown): boolean {
  if (!account || typeof account !== "object") return false;
  const info = account as {
    apiProvider?: unknown;
    tokenSource?: unknown;
    apiKeySource?: unknown;
    email?: unknown;
  };
  if (info.apiProvider !== undefined && info.apiProvider !== "firstParty") return false;
  if (typeof info.email === "string" && info.email.length > 0) return false;
  if (typeof info.apiKeySource === "string" && info.apiKeySource.length > 0 && info.apiKeySource !== "none") {
    return false;
  }
  return info.tokenSource === "none";
}
