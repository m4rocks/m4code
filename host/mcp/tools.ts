/** m4code's tools as `tools/list` describes them. */
import { HARNESSES } from "../store/wire.ts";

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly type: "object"; readonly properties: object; readonly required?: readonly string[] };
  readonly _meta?: object;
}

const tool = (name: string, description: string, properties: object, required: readonly string[] | null): Tool => ({
  name,
  description,
  inputSchema: { type: "object", properties, ...(required === null ? {} : { required }) },
});
const text = (description: string) => ({ type: "string", description });
const flag = (description: string) => ({ type: "boolean", description });
const whole = (minimum: number, maximum: number, description: string) => ({ type: "integer", minimum, maximum, description });
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Claude Code defers MCP tools behind ToolSearch, and a model rarely goes looking for a bookkeeping or a question tool:
 * these are sent with their schema from the start. */
const upfront = { "anthropic/alwaysLoad": true };

const ownTools = (): Tool[] =>
  (
    [
      [
        "link_session",
        "Link this session to another one, so m4code shows them together in the sidebar. Use it when this work continues, builds on or was prompted by another m4code session. Find the id with search_sessions. Silent; once per pair.",
        "The id of the other session, from search_sessions",
      ],
      [
        "unlink_session",
        "Take back a link made with link_session, for a session that no longer relates to this one. Silent.",
        "The id of the other session",
      ],
    ] as const
  ).map(([name, description, id]) => ({ ...tool(name, description, { id: text(id) }, ["id"]), _meta: upfront }));

const modelTools = (): Tool[] => [
  tool(
    "list_models",
    "List the models available to switch to with set_model or start_code_session, across every coding agent enabled in m4code, along with current subscription usage and pace when available. One per line, as harness:model-id, then its name; the current one is marked. Pass `device` to inspect a linked peer device.",
    { device: text("Optional device name or host id (from list_devices); defaults to this device") },
    null,
  ),
  tool(
    "set_model",
    "Switch this session (or another session named by `id`) to another model or effort. Name the model exactly as list_models prints it (harness:model-id); call list_models first. On the same harness it applies from the next request. On another harness m4code hands the conversation over (after the current turn ends if busy). Call it only when the user asked to switch; if they didn't say which model, ask them, but never ask them to confirm a switch they asked for. Don't ask about effort.",
    {
      id: text("Optional session id to update (defaults to this session)"),
      device: text("Optional device name or host id when updating a session on a linked peer (auto-detected if omitted)"),
      model: text("harness:model-id, as list_models prints it (e.g. codex:gpt-6, claude:opus)"),
      effort: text(
        "Only when the user named one: low, medium, high, xhigh or max. list_models shows which levels each model supports.",
      ),
    },
    null,
  ),
];

const interactiveTools = (): Tool[] =>
  (
    [
      [
        "ask_user",
        "Ask the user a multiple-choice question in m4code's UI and wait for their answer. Use this instead of any built-in question tool. If the user takes too long, it returns without an answer and the answer arrives later as their message.",
      ],
      [
        "ask_user_async",
        "Ask the user a multiple-choice question in m4code's UI without waiting: it returns at once, and the user's answer arrives later as their next message, quoting the question. Use it when you can go on with other work, or end your turn, until they answer.",
      ],
    ] as const
  ).map(([name, description]) => ({
    ...tool(
      name,
      description,
      {
        question: text("The question to ask the user"),
        options: {
          type: "array",
          minItems: 1,
          description: "Selectable choices shown to the user",
          items: {
            type: "object",
            properties: { label: text("Short option label"), description: text("Optional explanation of this option") },
            required: ["label"],
          },
        },
        multi_select: flag("Allow the user to select multiple options with checkboxes (default false)"),
      },
      ["question", "options"],
    ),
    _meta: upfront,
  }));

const architectureTools = (): Tool[] => [
  tool(
    "architecture_map",
    "The project's architecture as named components (id, name, purpose, parent, file count) with the import counts to sibling components (dependsOn, usedBy), counted from source. Pass a component id for that component and its sub-components with their files. Read-only; the user maps the project in m4code's Architecture pane.",
    { component: text("A component id from an earlier call (optional)") },
    null,
  ),
  tool(
    "architecture_lookup",
    "Which architecture component owns a file or folder, its place in the component tree, and what that component depends on and is used by. Read-only.",
    { path: text("A file or folder relative to the project root") },
    ["path"],
  ),
];

function lspTools(): Tool[] {
  const position = {
    path: text("File path relative to the workspace"),
    line: { type: "integer", minimum: 1, description: "1-based line number" },
    column: { type: "integer", minimum: 1, description: "1-based column number (default 1)" },
  };
  return [
    tool(
      "lsp_diagnostics",
      "Compiler and type errors/warnings for a workspace file from the host language server. Read-only.",
      { path: text("File path relative to the workspace") },
      ["path"],
    ),
    tool(
      "lsp_definition",
      "Jump to a symbol's definition with its surrounding code slice via the host language server. Read-only.",
      position,
      ["path", "line"],
    ),
    tool(
      "lsp_references",
      "Find exact call sites and references for a symbol via the host language server. Read-only.",
      { ...position, limit: whole(1, 100, "Max references to return (default 30)") },
      ["path", "line"],
    ),
    tool(
      "lsp_symbols",
      "List a file's symbol outline (pass `path`) or search workspace symbols (pass `query`). Read-only.",
      {
        path: text("File path relative to the workspace for a document outline"),
        query: text("Symbol substring for workspace search"),
        language: text("Optional language id (rust, typescript, go, python, cpp) for workspace search"),
      },
      null,
    ),
    tool(
      "lsp_hover",
      "Return the compact type signature and documentation at a position via the host language server. Read-only.",
      position,
      ["path", "line"],
    ),
  ];
}

const checkTools = (): Tool[] => [
  tool(
    "run_check",
    "Run a build, typecheck, lint, or test command in the workspace and return a failure-focused summary plus the full raw log path. Respects the session's permission mode.",
    {
      command: text("The verification command to run"),
      cwd: text("Optional subfolder inside the workspace"),
      runner: {
        type: "string",
        enum: ["cargo", "vitest", "tsc", "pytest", "go", "jest", "lint", "generic"],
        description: "Optional output parser override",
      },
      timeout_seconds: whole(5, 300, "Optional timeout in seconds (default 120)"),
    },
    ["command"],
  ),
];

function bridgeTools(): Tool[] {
  const harness = text(`Filter by harness (${HARNESSES.join(", ")})`);
  const device = text(
    "Optional device name or host id from list_devices (auto-detected for known sessions; defaults to this device)",
  );
  const effort = {
    type: "string",
    enum: EFFORTS,
    description: "Only when the user named one (optional); list_models shows which levels each model supports.",
  };
  const project = text("Filter by project name or folder substring");
  const status = text("Filter by status (working, idle, needs_you, stopped, failed, limited, active, closed)");
  return [
    tool(
      "list_devices",
      "List this device and linked/discovered peer devices in m4code, with their reachability and session counts. Read-only.",
      {},
      [],
    ),
    tool(
      "list_code_sessions",
      "List the user's coding-agent sessions across this device and linked devices (id, title, folder, harness/model, status, closed/pinned, device, created/updated). Read-only.",
      {
        include_closed: flag("Include closed sessions (default false)"),
        project,
        harness,
        status,
        device,
        limit: whole(1, 100, "Max sessions to return (default 50)"),
      },
      [],
    ),
    tool(
      "read_code_session",
      "Read the conversation history and metadata of a coding-agent session in m4code (running or closed, local or on a linked device). Read-only.",
      {
        id: text("The session id from list_code_sessions or search_sessions"),
        lines: whole(1, 400, "How many lines to return (default 120, 40 with detail, max 400)"),
        detail: flag("Add times, durations, result excerpts (secrets redacted) and worker ids (default false)"),
        start: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based line number to start from (omit to read the latest lines)",
        },
        device,
      },
      ["id"],
    ),
    tool(
      "search_sessions",
      "Search the user's coding-agent sessions by words across titles, projects, folders, worktrees, models and message transcripts (returns matching snippets). Supports filtering by project, harness, status, closed state and device. Read-only.",
      {
        query: text("Words to look for across metadata and conversation messages (optional)"),
        project,
        harness,
        status,
        include_closed: flag("Include closed sessions (default true)"),
        device,
        limit: whole(1, 50, "Max results to return (default 20)"),
      },
      [],
    ),
    tool(
      "search_projects",
      "Search the user's projects (name, folder, git branch) by words. Pass a project's name as `folder` to start_code_session or set_session_device. Read-only.",
      { query: text("Words to look for (optional: without it, every project)"), device },
      [],
    ),
    tool(
      "start_code_session",
      "Create a user-owned conversation in a project (on this device or a linked peer device). Only create a session when the user wants a new session; use a subagent for the model's delegated work. Auto-links local sessions to this one. Uses the user's default permission mode for new sessions.",
      {
        folder: text("Project name or folder path"),
        prompt: text("First message for the new session (optional, up to 20,000 chars)"),
        model: text("A model as list_models prints it, harness:model-id (optional: the user's default otherwise)"),
        effort,
        device,
      },
      ["folder"],
    ),
    tool(
      "send_session_message",
      "Send a message to another m4code session (local or on a linked device), queuing behind a running turn unless `steer` is true. Optionally wait for its turn to finish and return its reply.",
      {
        id: text("The target session id from list_code_sessions or search_sessions"),
        message: text("The message to send (up to 20,000 characters)"),
        device,
        steer: flag("Steer into a running turn instead of queuing behind it (default false)"),
        wait: flag("Wait for the target session's turn to finish and return its reply (default false)"),
        timeout_seconds: whole(1, 240, "Max seconds to wait when `wait` is true (default 120)"),
      },
      ["id", "message"],
    ),
    tool(
      "set_session_device",
      "Move this session (or another session named by `id`) to another linked device, carrying its conversation history and closing the old copy. Only call when the user asks to move a session to another device. If moving this session, end your turn right after.",
      {
        device: text("Target device name or host id from list_devices"),
        id: text("Optional session id to move (defaults to this session)"),
        source_device: text("Optional source device name or host id when moving a session from another peer"),
        folder: text("Optional project name or folder path on the target device (defaults to matching project name)"),
        model: text("Optional harness:model-id on the target device"),
        effort,
        prompt: text("Optional follow-up message to run on the target device after moving"),
      },
      ["device"],
    ),
    tool(
      "close_session",
      "Close or reopen a session (local or on a linked device). Closing stops its agent and subagents. Only call when the user asks to close or reopen sessions.",
      {
        id: text("The session id from list_code_sessions or search_sessions"),
        closed: flag("true to close (default), false to reopen"),
        device,
      },
      ["id"],
    ),
    tool(
      "list_worktrees",
      "List the git worktrees of this session's project: the main checkout and every linked worktree, with its branch, whether this session is in it, and how many other sessions work there. Read-only.",
      {},
      [],
    ),
    tool(
      "switch_worktree",
      "Move this session into another git worktree of its project: `main` for the main checkout, the name of a worktree the project has, or a new name to make one. m4code restarts this session in that folder once your turn ends and sends you a message to continue the task there, so end your turn after the call without more tool calls.",
      {
        worktree: text("`main`, a worktree's name, or a new name (letters, digits, - and _)"),
        base: {
          type: "string",
          enum: ["main", "current"],
          description:
            "For a new worktree: start from origin's default branch (main, the default) or from the commit the main checkout is on (current)",
        },
      },
      ["worktree"],
    ),
  ];
}

function subagentTools(targets: readonly string[]): Tool[] {
  const id = text("The subagent id returned by spawn_subagent");
  const prompt = text("The task or follow-up, at most 20,000 characters");
  return [
    tool(
      "spawn_subagent",
      "Start a model-owned worker for delegated work within the current session. Its report returns to this chat. Sessions are user-owned conversations; use a subagent when you need another agent to help with your task. Returns at once. Follow the user's and project's delegation rules. The child uses the configured edit permissions; read-only parents cannot grant edits. Use list_models for model ids and the efforts each model supports; omit `effort` for the model's default.",
      {
        harness: { type: "string", enum: targets },
        model: { type: "string" },
        effort: {
          type: "string",
          enum: EFFORTS,
          description: "Optional; list_models shows the levels the chosen model supports. Omit for the model's default.",
        },
        prompt,
      },
      ["harness", "prompt"],
    ),
    tool("list_subagents", "List this session's children, their states and latest reports.", {}, []),
    tool(
      "send_subagent_message",
      "Send a follow-up to a child, resuming it if stopped. A message sent during its turn runs after that turn. Its report arrives as a message. If the child is blocked on a request, pass the exact decline_request_id from its notice to decline that request and give alternative instructions. This never approves access or answers as the user. Leave decisions that require the user pending.",
      { id, prompt, decline_request_id: { type: "string", minLength: 1 } },
      ["id", "prompt"],
    ),
    tool(
      "wait_subagent",
      "Block this turn until a child's turn finishes and return its latest report; a report the wait returns does not also arrive as a message. Only needed when you can't go on without it. Returns early when the child is blocked on a question or permission request; calling it again returns at once until that request is settled. A timeout returns its current state without stopping it.",
      { id, timeout_seconds: { type: "integer", minimum: 1, maximum: 240 } },
      ["id"],
    ),
    tool(
      "stop_subagent",
      "Stop this session's child and its descendants. Keep their conversations for later follow-ups.",
      { id },
      ["id"],
    ),
  ];
}

const asymmetricTools = (): Tool[] => [
  tool(
    "ask_advisor",
    "Consult a strong allowed model for a concise read-only second opinion whenever facing a non-trivial design decision, tricky bug, uncertainty, independent diff review, or repeated failures. Always prefer this over guessing, looping, or any built-in advisor; it sees the workspace and your supplied context, not the conversation. To have it review a diff, set `review`: the answer then states its scope, verdict, evidence and uncovered files, and fails as incomplete rather than pass for a clean review.",
    {
      question: { type: "string", maxLength: 2000 },
      context: { type: "string", maxLength: 24000, description: "Key facts, constraints and attempts" },
      review: { type: "boolean", description: "Review the changed files (uncommitted ones unless `base` says otherwise). Leave out for design questions" },
      base: text("With `review`: the commit or branch to compare with (default HEAD)"),
      paths: { type: "array", items: { type: "string" }, description: "With `review`: limit it to these changed files or folders" },
      harness: { type: "string" },
      model: text("Model id or harness:model-id"),
    },
    ["question"],
  ),
  tool(
    "scout_context",
    "Prefer this over bulk file reads or built-in research subagents: run a bounded read-only scout on a fast/small allowed subagent (with architecture and LSP tools) to gather a compact Context Pack of exact files, line ranges, symbols and invariants before diving into edits.",
    {
      question: text("What to locate or understand in the codebase"),
      focus_paths: { type: "array", items: { type: "string" }, description: "Optional paths to inspect first" },
      max_files: whole(1, 20, "Max files to include in the Context Pack (default 8)"),
      harness: text("Optional allowed subagent harness (defaults to a fast/small enabled model)"),
      model: text("Optional model id on that harness"),
    },
    ["question"],
  ),
  tool(
    "offload_fix",
    "Prefer this over manual retry loops or built-in fixers: delegate a deterministic compile, typecheck, lint, or test repair loop to a bounded fast/small fixer subagent with only the failing command, distilled diagnostics, and affected files.",
    {
      command: text("The failing verification command to make green"),
      diagnostics: text("Distilled error/failure output"),
      files: { type: "array", items: { type: "string" }, description: "Affected file paths relative to the workspace" },
      constraints: text("Optional constraints the fixer must preserve"),
      harness: text("Optional allowed subagent harness (defaults to a fast/small enabled model)"),
      model: text("Optional model id on that harness"),
    },
    ["command", "diagnostics", "files"],
  ),
];

export const WORKSPACE = tool(
  "workspace_context",
  "Return the current m4code working directory, project root, worktree and branch for this session.",
  {},
  null,
);

/** Every tool a session might be given, in the order they are listed. */
export const allTools = (targets: readonly string[]): Tool[] => [
  ...ownTools(),
  ...modelTools(),
  ...interactiveTools(),
  ...architectureTools(),
  ...lspTools(),
  ...checkTools(),
  ...bridgeTools(),
  ...subagentTools(targets),
  ...asymmetricTools(),
];
