import type { Attachment } from "@/protocol/Attachment";
import type { CreateThread } from "@/protocol/CreateThread";
import type { Device } from "@/protocol/Device";
import type { DirEntry } from "@/protocol/DirEntry";
import type { FileDiff } from "@/protocol/FileDiff";
import type { GitStatus } from "@/protocol/GitStatus";
import type { Harness } from "@/protocol/Harness";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { Pairing } from "@/protocol/Pairing";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { Scheduled } from "@/protocol/Scheduled";
import type { SendMessage } from "@/protocol/SendMessage";
import type { SkillInfo } from "@/protocol/SkillInfo";
import type { SpendDay } from "@/protocol/SpendDay";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";

import type { Connection } from "./rpc";

/**
 * Every host method, typed. One `Connection` is shared app-wide; `setConnection` is called once at startup.
 * See `src-tauri/src/host/CONTRACT.md` for the table these wrap.
 */

let connection: Connection | null = null;

export function setConnection(next: Connection | null): void {
  connection = next;
}

export function getConnection(): Connection | null {
  return connection;
}

function call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!connection) {
    return Promise.reject(new Error(`cannot call ${method}: the host is not connected`));
  }
  return connection.request<T>(method, params);
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

export interface FileText {
  text: string | null;
  binary: boolean;
  size: number;
}

export interface Branches {
  current: string | null;
  local: string[];
}

export interface GithubItem {
  number: number;
  title: string;
  state: string;
  author: string;
  url: string;
  updatedAt: number;
}

export interface ImporterPreview {
  projects: number;
  threads: number;
  path: string | null;
}

export interface ImporterResult {
  projects: number;
  threads: number;
}

export interface ClientIdentity {
  clientKind: "desktop" | "browser" | "mobile";
  deviceName: string;
}

export type TriageAction =
  | "settle"
  | "unsettle"
  | "pin"
  | "unpin"
  | "archive"
  | "unarchive"
  | "snooze"
  | "unsnooze"
  | "read"
  | "unread";

export type QuestionAnswers = Record<string, string | string[] | boolean>;

export const api = {
  hello: (identity: ClientIdentity) => call<Welcome>("host.hello", { ...identity }),

  getThread: (id: string) => call<ThreadDetail>("threads.get", { id }),
  unsubscribeThread: (id: string) => call<null>("threads.unsubscribe", { id }),
  createThread: (thread: CreateThread) => call<ThreadSummary>("threads.create", { ...thread }),
  renameThread: (id: string, title: string) => call<null>("threads.rename", { id, title }),
  deleteThread: (id: string) => call<null>("threads.delete", { id }),
  setThreadOption: (id: string, category: string, value: string) =>
    call<null>("threads.setOption", { id, category, value }),
  setThreadPermission: (id: string, permission: Permission) =>
    call<null>("threads.setPermission", { id, permission }),
  setThreadHarness: (id: string, harness: Harness, model?: string | null) =>
    call<null>("threads.setHarness", { id, harness, ...(model === undefined ? {} : { model }) }),
  setThreadLimitPolicy: (id: string, policy: LimitPolicy) =>
    call<null>("threads.setLimitPolicy", { id, policy }),
  triageThread: (id: string, action: TriageAction, until?: number) =>
    call<null>("threads.triage", { id, action, ...(until === undefined ? {} : { until }) }),
  interruptThread: (id: string) => call<null>("threads.interrupt", { id }),
  stopThread: (id: string) => call<null>("threads.stop", { id }),
  compactThread: (id: string) => call<null>("threads.compact", { id }),
  rewindThread: (id: string, ordinal: number, files: boolean) =>
    call<null>("threads.rewind", { id, ordinal, files }),
  forkThread: (id: string, entryIndex: number) => call<ThreadSummary>("threads.fork", { id, entryIndex }),
  reviewThread: (id: string) => call<ThreadSummary>("threads.review", { id }),

  sendMessage: (message: SendMessage) => call<{ queued: boolean }>("message.send", { ...message }),
  removeQueued: (threadId: string, id: string) => call<null>("queue.remove", { threadId, id }),
  editQueued: (threadId: string, id: string, text: string) =>
    call<null>("queue.edit", { threadId, id, text }),
  respondApproval: (threadId: string, requestId: string, optionId: string | null) =>
    call<null>("approval.respond", { threadId, requestId, optionId }),
  respondQuestion: (threadId: string, requestId: string, answers: QuestionAnswers | null) =>
    call<null>("question.respond", { threadId, requestId, answers }),

  addProject: (path: string) => call<Project>("projects.add", { path }),
  removeProject: (id: string) => call<null>("projects.remove", { id }),
  updateProject: (id: string, patch: { name?: string; trusted?: boolean }) =>
    call<null>("projects.update", { id, ...patch }),

  browse: (path?: string) => call<BrowseResult>("fs.browse", path === undefined ? {} : { path }),
  listFiles: (root: string, path?: string) =>
    call<DirEntry[]>("files.list", path === undefined ? { root } : { root, path }),
  readFile: (path: string) => call<FileText>("files.read", { path }),
  writeFile: (path: string, text: string) => call<null>("files.write", { path, text }),
  searchFiles: (root: string, query: string, limit?: number) =>
    call<string[]>("files.search", { root, query, ...(limit === undefined ? {} : { limit }) }),

  gitStatus: (cwd: string) => call<GitStatus>("git.status", { cwd }),
  gitDiff: (cwd: string, path?: string, staged?: boolean) =>
    call<FileDiff[]>("git.diff", {
      cwd,
      ...(path === undefined ? {} : { path }),
      ...(staged === undefined ? {} : { staged }),
    }),
  checkpointDiff: (threadId: string, ordinal: number) =>
    call<FileDiff[]>("git.checkpointDiff", { threadId, ordinal }),
  generateCommitMessage: (cwd: string) => call<string>("git.generateMessage", { cwd }),
  commit: (cwd: string, message: string, push: boolean) =>
    call<string>("git.commit", { cwd, message, push }),
  push: (cwd: string) => call<string>("git.push", { cwd }),
  createPr: (cwd: string, title: string, body: string, threadId?: string) =>
    call<string>("git.createPr", { cwd, title, body, ...(threadId === undefined ? {} : { threadId }) }),
  branches: (cwd: string) => call<Branches>("git.branches", { cwd }),
  switchBranch: (cwd: string, branch: string, create: boolean) =>
    call<string>("git.switch", { cwd, branch, create }),

  openTerminal: (cwd: string, cols: number, rows: number) =>
    call<{ id: string }>("terminal.open", { cwd, cols, rows }),
  terminalInput: (id: string, data: string) => call<null>("terminal.input", { id, data }),
  resizeTerminal: (id: string, cols: number, rows: number) =>
    call<null>("terminal.resize", { id, cols, rows }),
  closeTerminal: (id: string) => call<null>("terminal.close", { id }),

  usageWindows: () => call<UsageWindow[]>("usage.windows"),
  usageSpend: (days: number) => call<SpendDay[]>("usage.spend", { days }),

  getSettings: () => call<JsonValue>("settings.get"),
  setSettings: (path: string, value: JsonValue) => call<null>("settings.set", { path, value }),

  devices: () => call<Device[]>("devices.list"),
  pairDevice: () => call<Pairing>("devices.pair"),
  redeemPairing: (code: string, name: string) => call<{ token: string }>("devices.redeem", { code, name }),
  revokeDevice: (id: string) => call<null>("devices.revoke", { id }),

  scheduled: () => call<Scheduled[]>("scheduled.list"),
  saveScheduled: (entry: Scheduled) => call<null>("scheduled.save", { ...entry }),
  deleteScheduled: (id: string) => call<null>("scheduled.delete", { id }),

  skills: () => call<SkillInfo[]>("skills.list"),
  toggleSkill: (name: string, enabled: boolean) => call<null>("skills.toggle", { name, enabled }),

  github: (cwd: string, kind: "issues" | "pulls", state?: "open" | "closed") =>
    call<GithubItem[]>("github.list", { cwd, kind, ...(state === undefined ? {} : { state }) }),

  importerPreview: () => call<ImporterPreview>("importer.preview"),
  runImporter: () => call<ImporterResult>("importer.run"),

  /** `POST /attachments`: the bytes go over HTTP, not JSON-RPC. Auth is the same cookie or token. */
  uploadAttachment: async (file: File): Promise<Attachment> => {
    const response = await fetch("/attachments", {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-File-Name": file.name,
      },
      body: file,
    });
    if (!response.ok) throw new Error(`attachment upload failed with ${response.status}`);
    return (await response.json()) as Attachment;
  },
};
