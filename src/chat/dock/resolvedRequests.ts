import { create } from "zustand";

import type { PendingRequest } from "@/protocol/PendingRequest";

import { type Answer, isSecret } from "./question.logic";

/**
 * A request the user has just settled, kept in the timeline where it occurred so the prompt does not vanish
 * abruptly when answered, when a new message is sent, or across a reload.
 */
export interface SettledRequest {
  id: string;
  kind: "question" | "permission";
  title: string;
  outcome: "answered" | "allowed" | "declined";
  /** The option picked or the answer given, when it adds information beyond the outcome. */
  detail: string | null;
  /** The command a password or key was asked for, and whether it was the administrator's. That it was typed says nothing of
   * how the command went. */
  secret?: { command: string; admin: boolean };
  /** Number of transcript entries present when this request was settled, for chronological placement. */
  afterEntry: number;
}

const STORAGE_KEY = "m4code.settledRequests";
const MAX_PER_THREAD = 24;

function loadStored(): Record<string, SettledRequest[]> {
  try {
    const raw = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, SettledRequest[]>)
      : {};
  } catch {
    return {};
  }
}

function saveStored(byThread: Record<string, SettledRequest[]>): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(STORAGE_KEY, JSON.stringify(byThread));
  } catch {
    // Ignore quota or storage restrictions.
  }
}

interface ResolvedRequests {
  byThread: Record<string, SettledRequest[]>;
  /** Records a settled request; the returned function takes it back out when the answer fails. */
  settle: (threadId: string, entry: SettledRequest) => () => void;
  /** Clears a thread's settled requests. */
  clear: (threadId: string) => void;
  dismiss: (threadId: string, id: string) => void;
}

export const useResolvedRequests = create<ResolvedRequests>()((set) => ({
  byThread: loadStored(),
  settle: (threadId, entry) => {
    set((state) => {
      const existing = (state.byThread[threadId] ?? []).filter((item) => item.id !== entry.id);
      const next = { ...state.byThread, [threadId]: [...existing, entry].slice(-MAX_PER_THREAD) };
      saveStored(next);
      return { byThread: next };
    });
    return () =>
      set((state) => {
        const next = {
          ...state.byThread,
          [threadId]: (state.byThread[threadId] ?? []).filter((item) => item.id !== entry.id),
        };
        saveStored(next);
        return { byThread: next };
      });
  },
  clear: (threadId) =>
    set((state) => {
      const next = { ...state.byThread, [threadId]: [] };
      saveStored(next);
      return { byThread: next };
    }),
  dismiss: (threadId, id) =>
    set((state) => {
      const next = {
        ...state.byThread,
        [threadId]: (state.byThread[threadId] ?? []).filter((item) => item.id !== id),
      };
      saveStored(next);
      return { byThread: next };
    }),
}));

/** The answer a question was settled with, as one line: option labels where they exist, typed text as written. A secret
 * is left out, since this line is shown and stored. */
function describeAnswers(request: PendingRequest, answers: Record<string, Answer>): string | null {
  if (request.kind !== "question") return null;
  const parts: string[] = [];
  for (const field of request.fields) {
    const chosen = answers[field.field];
    if (isSecret(field.kind)) continue;
    const values = chosen === undefined ? [] : Array.isArray(chosen) ? chosen : [chosen];
    const labels = values.map((value) =>
      typeof value === "boolean"
        ? value ? "Yes" : "No"
        : (field.options.find((option) => option.value === value)?.label ?? value),
    );
    const note = field.note === null ? undefined : answers[field.note.field];
    if (typeof note === "string" && note.trim().length > 0) labels.push(note.trim());
    if (labels.length > 0) parts.push(labels.join(", "));
  }
  return parts.length === 0 ? null : parts.join("; ");
}

/** The settled entry for a question answered with `answers`, or declined when they are null. */
export function settledQuestion(
  request: PendingRequest,
  answers: Record<string, Answer> | null,
  afterEntry = 0,
): SettledRequest | null {
  if (request.kind !== "question") return null;
  const secret = request.fields.flatMap(({ kind }) => (isSecret(kind) ? [{ command: kind.Secret.command, admin: kind.Secret.admin }] : []))[0];
  return {
    id: request.id,
    kind: "question",
    title: request.title,
    outcome: answers === null ? "declined" : "answered",
    detail: answers === null ? null : describeAnswers(request, answers),
    ...(secret === undefined ? {} : { secret }),
    afterEntry,
  };
}

/**
 * The question and answer in the message a host sends when a question the agent did not wait on is answered
 * (`> question`, a blank line, the answer). Null for text of any other shape.
 */
export function parseAnswerMessage(text: string): { title: string; detail: string } | null {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const quoted = lines.findIndex((line) => !line.startsWith(">"));
  if (quoted < 1 || lines[quoted] !== "") return null;
  const title = lines.slice(0, quoted).map((line) => line.replace(/^> ?/, "")).join("\n").trim();
  const detail = lines.slice(quoted + 1).join("\n").trim();
  return title === "" || detail === "" ? null : { title, detail };
}

/** Option names that merely repeat the outcome ("Allowed · ... · Allow" / "Declined · ... · Reject"). */
const REDUNDANT_PERMISSION_LABELS = new Set(["allow", "allow once", "reject", "reject once", "decline", "deny", "cancel"]);

/** The settled entry for a permission answered with `optionId`, or declined when it is null. */
export function settledApproval(
  request: PendingRequest,
  optionId: string | null,
  afterEntry = 0,
): SettledRequest | null {
  if (request.kind !== "permission") return null;
  const option = optionId === null ? null : (request.options.find((choice) => choice.id === optionId) ?? null);
  const declined = optionId === null || option?.kind.startsWith("reject") === true;
  const name = option?.name.trim() ?? null;
  const detail = name !== null && !REDUNDANT_PERMISSION_LABELS.has(name.toLowerCase()) ? name : null;
  return {
    id: request.id,
    kind: "permission",
    title: request.title,
    outcome: declined ? "declined" : "allowed",
    detail,
    afterEntry,
  };
}
