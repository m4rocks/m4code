/** The tools that only read: devices, sessions, projects and models, here or on a linked desktop. */
import { basename } from "node:path";

import { Effect } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Project } from "@/protocol/Project";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";

import { word } from "../agents/args.ts";
import { type Failure, failure } from "../base/errors.ts";
import { at, count, text } from "../base/json.ts";
import { redact } from "../base/redact.ts";
import { firstChars, lastChars } from "../base/text.ts";
import { isBusy } from "../core/sessions.ts";
import { isHarnessStart } from "../harness/thread/entry.ts";
import { detailsOf } from "../harness/thread/tool.ts";
import type { Host } from "../host.ts";
import { resolveDevice } from "../peers/targets.ts";
import { gitBranch } from "../platform/git-branch.ts";
import type { Usage } from "../usage/usage.ts";
import { type Forward, targetOf } from "./routing.ts";

export const NO_ID = "Give the id of a session, from list_code_sessions or search_sessions.";
export const UNKNOWN_ID = "No session has that id. Find one with list_code_sessions or search_sessions.";

export const statusLabel = (status: ThreadStatus): string => (status === "needsYou" ? "needs_you" : status);

export const pathLabel = (path: string): string => basename(path) || path;

const modelTag = (thread: ThreadSummary) => (thread.model ? `${thread.harness}:${thread.model}` : thread.harness);

const folderName = (thread: ThreadSummary, projects: readonly Project[]) =>
  projects.find((project) => project.id === thread.projectId)?.name ?? thread.cwd;

function ago(time: number, now: number): string {
  const seconds = Math.floor(Math.max(now - time, 0) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/** `created 2d ago · updated 5m ago`, so the model can tell how old a session is. */
function stamps(thread: ThreadSummary): string {
  const now = Date.now();
  return `created ${ago(thread.createdAt, now)} · updated ${ago(thread.lastActivity, now)}`;
}

interface Row {
  readonly thread: ThreadSummary;
  readonly folder: string;
  /** The device it is on, when not this one. */
  readonly device: string | null;
}

function line({ thread, folder, device }: Row, asking: string, snippet: string | null): string {
  const parts = [`id ${thread.id}`, thread.title, folder, modelTag(thread), statusLabel(thread.status)];
  if (thread.closedAt !== null) parts.push("closed");
  if (thread.pinnedAt !== null) parts.push("pinned");
  if (device !== null) parts.push(`device ${device}`);
  parts.push(stamps(thread));
  if (device === null && thread.id === asking) parts.push("this session");
  const said = `- ${parts.join(" · ")}`;
  return snippet === null || snippet === "" ? said : `${said}\n  match: ${snippet}`;
}

/** Which sessions a listing or search asked for. */
function allows(host: Host, args: unknown, closedByDefault: boolean): (row: Row) => boolean {
  const asked = at(args, "include_closed");
  const includeClosed = typeof asked === "boolean" ? asked : closedByDefault;
  const project = word(args, "project")?.toLowerCase() ?? null;
  const harness = word(args, "harness")?.toLowerCase() ?? null;
  const status = word(args, "status")?.toLowerCase() ?? null;
  return ({ thread, folder }) => {
    const statusMatches = () => {
      if (status === "active" || status === "open") return thread.closedAt === null;
      if (status === "closed") return thread.closedAt !== null;
      if (status === "running") return isBusy(thread.status) || thread.status === "idle";
      return statusLabel(thread.status) === status;
    };
    return (
      (includeClosed || thread.closedAt === null) &&
      (project === null || folder.toLowerCase().includes(project) || thread.cwd.toLowerCase().includes(project)) &&
      (harness === null ||
        thread.harness.toLowerCase() === harness ||
        host.adapter(thread.harness).name.toLowerCase() === harness) &&
      (status === null || statusMatches())
    );
  };
}

const queryWords = (args: unknown): string[] =>
  (text(at(args, "query")) ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((part) => part !== "");

/** How much of a call's result an audit shows. */
const EXCERPT_CHARS = 300;
/** How far into a long result it looks: far more than is shown, so what gives a secret away is in there with it. */
const SCANNED_CHARS = 20_000;

/** What a call answered, on one line. A command is judged by how it ended, so its excerpt is the end. */
function excerpt(call: ToolCall): string {
  const { stdout, stderr, output, response } = detailsOf(call);
  const printed = [stdout, output, stderr].filter(Boolean).join("\n");
  const said = printed || response || call.content.flatMap((part) => ("Text" in part ? [part.Text] : [])).join("\n");
  const ran = call.kind === "execute";
  const plain = redact(ran ? said.slice(-SCANNED_CHARS) : said.slice(0, SCANNED_CHARS))
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= EXCERPT_CHARS) return plain;
  return ran ? `…${lastChars(plain, EXCERPT_CHARS)}` : `${firstChars(plain, EXCERPT_CHARS)}…`;
}

/** A call with what an audit asks about it: how long it took, how it exited, which worker it started, what it answered. */
function detailedCall(call: ToolCall): string {
  const { elapsed_ms: took, exit_code: code } = detailsOf(call);
  const facts: string[] = [call.status];
  if (took !== null) facts.push(took < 1_000 ? `${took}ms` : `${(took / 1_000).toFixed(1)}s`);
  if (code !== null) facts.push(`exit ${code}`);
  if (call.child_thread_id) facts.push(`worker ${call.child_thread_id}`);
  const result = excerpt(call);
  return `[tool] ${call.title} (${facts.join(", ")})${result === "" ? "" : `\n  → ${result}`}`;
}

/**
 * The conversation as plain lines, so a model reads it the way a person would. With `times`, when each entry was made,
 * each line says that and more, with secrets taken out. Both ways give the same lines, so their numbers agree.
 */
function transcript(entries: readonly Entry[], times: readonly (number | null)[] | null): string[] {
  return entries.flatMap((entry, index) => {
    const said = ((): string | null => {
      if ("User" in entry) return `user: ${entry.User}`;
      if ("Agent" in entry) return `agent: ${entry.Agent}`;
      if ("Notice" in entry) {
        const worker = times !== null && entry.Notice.threadId ? ` (worker ${entry.Notice.threadId})` : "";
        return `[m4code] ${entry.Notice.text}${worker}`;
      }
      if (!("Tool" in entry) || isHarnessStart(entry.Tool)) return null;
      return times === null ? `[tool] ${entry.Tool.title} (${entry.Tool.status})` : detailedCall(entry.Tool);
    })();
    if (said === null) return [];
    const at = times?.[index] ?? null;
    if (times === null) return [said];
    return [`${at === null ? "" : `${new Date(at).toISOString().slice(0, 19)}Z `}${redact(said)}`];
  });
}

export interface ReadingNeeds {
  readonly forward: Forward;
  readonly peers: () => readonly PeerSummary[];
  readonly usage: Pick<Usage, "overview">;
}

export function reading(host: Host, needs: ReadingNeeds) {
  /** The top-level sessions `filter` lets through, here and then on linked devices with `everywhere`. */
  const rows = (filter: (row: Row) => boolean, everywhere: boolean): Row[] => {
    const projects = host.db.projects();
    const here: Row[] = host.db.threads().map((thread) => ({ thread, folder: folderName(thread, projects), device: null }));
    const there: Row[] = everywhere
      ? needs
          .peers()
          .flatMap((peer) => peer.threads.map((thread) => ({ thread, folder: pathLabel(thread.cwd), device: peer.hostName })))
      : [];
    return [...here, ...there].filter((row) => row.thread.parentId === null && filter(row));
  };

  const listDevices = (): string => {
    const projects = host.db.projects().length;
    const active = host.db.threads().filter((thread) => thread.parentId === null && thread.closedAt === null).length;
    return [
      `- ${host.hostName} · id ${host.environmentId} · this device · ${projects} projects · ${active} active sessions`,
      ...needs.peers().map((peer) => {
        const link = peer.linked ? "linked" : "discovered (link in Settings → Devices to interact)";
        const reach = peer.reachable ? "reachable" : "offline";
        return `- ${peer.hostName} · id ${peer.hostId} · ${link} · ${reach} · ${peer.threads.length} sessions`;
      }),
    ].join("\n");
  };

  const listLocal = (asking: string, args: unknown, everywhere: boolean): string => {
    const limit = Math.min(Math.max(count(at(args, "limit")) ?? 50, 1), 100);
    const lines = rows(allows(host, args, false), everywhere)
      .sort((a, b) => b.thread.lastActivity - a.thread.lastActivity)
      .slice(0, limit)
      .map((row) => line(row, asking, null));
    return lines.length === 0 ? "No coding sessions." : lines.join("\n");
  };

  const searchLocal = (asking: string, args: unknown, everywhere: boolean): string => {
    const wanted = queryWords(args);
    const limit = Math.min(Math.max(count(at(args, "limit")) ?? 20, 1), 50);
    const snippets = host.db.searchThreadSnippets(wanted);
    const found = rows(allows(host, args, true), everywhere).flatMap((row) => {
      const { thread, folder, device } = row;
      const details = [thread.title, folder, thread.cwd, thread.worktree ?? "", thread.harness, thread.model ?? "", device ?? ""]
        .join(" ")
        .toLowerCase();
      const inDetails = wanted.every((part) => details.includes(part));
      // Only this device's conversations can be read here.
      const snippet = device === null ? (snippets.get(thread.id) ?? null) : null;
      return inDetails || snippet !== null
        ? [{ inDetails, activity: thread.lastActivity, said: line(row, asking, snippet) }]
        : [];
    });
    // Matching details first, then the newest activity.
    found.sort((a, b) => Number(b.inDetails) - Number(a.inDetails) || b.activity - a.activity);
    return found.length === 0
      ? "Nothing matches."
      : found
          .slice(0, limit)
          .map((hit) => hit.said)
          .join("\n");
  };

  const projectsLocal = (args: unknown): string => {
    const wanted = queryWords(args);
    const lines = host.db
      .projects()
      .filter((project) => {
        const haystack = `${project.name} ${project.path}`.toLowerCase();
        return wanted.every((part) => haystack.includes(part));
      })
      .slice(0, 30)
      .map((project) => {
        const branch = gitBranch(project.path);
        return `- ${project.name} · ${project.path}${branch === null ? "" : ` · branch ${branch}`}`;
      });
    return lines.length === 0 ? "No project matches." : lines.join("\n");
  };

  const readLocal = (args: unknown): Effect.Effect<string, Failure> =>
    Effect.suspend(() => {
      const id = word(args, "id");
      if (id === null) return Effect.fail(failure(NO_ID));
      const thread = host.db.thread(id);
      if (thread === null) return Effect.fail(failure(UNKNOWN_ID));
      const detail = at(args, "detail") === true;
      // Detailed lines are several times as long.
      const wanted = Math.min(Math.max(count(at(args, "lines")) ?? (detail ? 40 : 120), 1), 400);
      const lines = transcript(host.db.entries(id), detail ? host.db.entryTimestamps(id) : null);
      const linked = host.db.linkedSessions(id);
      const meta = [`folder ${folderName(thread, host.db.projects())}`, modelTag(thread), statusLabel(thread.status)];
      if (thread.worktree !== null) meta.push(`worktree ${pathLabel(thread.worktree)}`);
      if (thread.closedAt !== null) meta.push("closed");
      if (linked.length > 0) meta.push(`linked: ${linked.join(", ")}`);
      const header = `“${thread.title}” (${stamps(thread)})\n${meta.join(" · ")}`;
      const total = lines.length;
      if (total === 0) return Effect.succeed(`${header}\n\nNo conversation yet.`);
      const asked = count(at(args, "start"));
      const start = asked === null ? Math.max(total - wanted, 0) : Math.min(Math.max(asked - 1, 0), total);
      if (start === total) {
        return Effect.succeed(`${header}\n\nNothing from line ${start + 1} on: the conversation has ${total} lines.`);
      }
      const end = Math.min(start + wanted, total);
      return Effect.succeed(`${header}\nShowing lines ${start + 1}–${end} of ${total}:\n\n${lines.slice(start, end).join("\n")}`);
    });

  /** The models `set_model` takes, with what is left of each agent's limits. */
  const modelLines = (asking: string): Effect.Effect<string> =>
    Effect.map(host.harnesses.models, (models) => {
      const thread = asking === "" ? null : host.db.thread(asking);
      const lines = models
        .filter((model) => model.id !== "")
        .map((model) => {
          const here = thread !== null && thread.harness === model.harness && thread.model === model.id;
          const efforts =
            model.efforts === null
              ? ""
              : model.efforts.length === 0
                ? " · no effort control"
                : ` · efforts: ${model.efforts.join(", ")}`;
          return `- ${model.harness}:${model.id} · ${model.name} (${host.adapter(model.harness).name})${efforts}${here ? " · current" : ""}`;
        });
      const listed = lines.length === 0 ? "No models are listed yet." : lines.join("\n");
      const usage = needs.usage.overview(Date.now());
      return usage === null ? listed : `${listed}\n\n${usage}`;
    });

  /** Answer here, or ask the device the call names. `everywhere` is whether the call named none. */
  const onDevice = <E>(tool: string, asking: string, args: unknown, here: (everywhere: boolean) => Effect.Effect<string, E>) =>
    Effect.gen(function* () {
      const device = word(args, "device");
      const peer = yield* resolveDevice(host, device);
      return yield* peer === null ? here(device === null) : needs.forward(peer, tool, args, asking);
    });

  const readSession = (args: unknown) =>
    Effect.gen(function* () {
      const id = word(args, "id");
      if (id === null) return yield* failure(NO_ID);
      const peer = yield* targetOf(host, id, word(args, "device"));
      return yield* peer === null ? readLocal(args) : needs.forward(peer, "read_code_session", args, "");
    });

  return {
    listDevices,
    listLocal,
    searchLocal,
    projectsLocal,
    readLocal,
    modelLines,
    list: (asking: string, args: unknown) =>
      onDevice("list_code_sessions", asking, args, (all) => Effect.sync(() => listLocal(asking, args, all))),
    search: (asking: string, args: unknown) =>
      onDevice("search_sessions", asking, args, (all) => Effect.sync(() => searchLocal(asking, args, all))),
    projects: (args: unknown) => onDevice("search_projects", "", args, () => Effect.sync(() => projectsLocal(args))),
    models: (asking: string, args: unknown) => onDevice("list_models", asking, args, () => modelLines(asking)),
    readSession,
  };
}
