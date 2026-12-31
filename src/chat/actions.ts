import { createContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import type { JSONContent } from "@tiptap/react";

import { useEditor } from "@/editor/editorStore";
import { messageOf } from "@/lib/errors";
import { getPlatform } from "@/platform";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Effort } from "@/protocol/Effort";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { activeSessionHostId, api } from "@/runtime/api";
import { preSendAfter, usePendingSends } from "@/runtime/pendingSends";
import { listOutbox, removeOutbox, replayHost, type OutboxRow, type ReplayHandlers } from "@/runtime/sendOutbox";
import { loadThread, releaseThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { patchThreadStateOptimistic, useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { clipQuote, NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { localDrafts, readDraft, writeDraft } from "@/composer/composer.logic";
import { addToDraft } from "@/composer/editor/draft.logic";
import { withoutAttachments } from "@/composer/editor/references.logic";
import { settledApproval, settledQuestion, useResolvedRequests, type SettledRequest } from "./dock/resolvedRequests";
import { buildRetryPrompt, nextThinkingLevel } from "./message/retry.logic";
import { checkpointForEntry } from "./timeline/timeline.logic";

/** Every host call the timeline's buttons make, with the failures turned into a toast instead of a crash. */

/** One place for the "it did not work" toast, so every failed host call reads the same. */
export function notifyFailure(title: string, error: unknown): void {
  toast.error(title, { description: messageOf(error) });
}

/** Runs `work`, saying `failure` when it does not work, once anything drawn ahead of the answer is taken back. */
async function attempt(failure: string, work: () => Promise<unknown>, takeBack?: (() => void) | null): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    takeBack?.();
    notifyFailure(failure, error);
    return false;
  }
}

/** The conversation something is drawn in, which is not the selected one in a pane beside it. */
export const InThread = createContext<string | null>(null);

/** Where relative links resolve: the folder and host of the conversation they are in, else of the one selected. */
export function linkBase(threadId: string | null): { cwd: string | null; hostId: string | undefined } {
  const id = threadId ?? useSelection.getState().threadId;
  const { threads, threadHosts } = useAppStore.getState();
  return id === null ? { cwd: null, hostId: undefined } : { cwd: threads[id]?.cwd ?? null, hostId: threadHosts[id] };
}

export function openFile(path: string, hostId?: string, line?: number): void {
  // The editor pane can be collapsed; a location or a checkpoint is only useful with the pane showing. On a phone
  // the pane renders the read-only mobile viewer instead of Monaco; EditorPane decides by width.
  const layout = useShellLayout.getState();
  if (layout.split?.kind !== "editor") layout.openSplit({ kind: "editor" });
  useEditor.getState().open({ kind: "file", path, hostId, line });
}

/**
 * Opens `path` in the file manager and raises its window. On this Windows desktop the shell does it: the host
 * process sits between the window and the click, and a spawn that far from the click's foreground lock cannot raise
 * what it opens, so the folder would land as a background tab. Remote hosts and browsers keep the host's
 * `platform.reveal`, which opens the folder on the machine that owns it.
 */
export async function revealFolder(path: string, hostId?: string | null): Promise<void> {
  const platform = await getPlatform();
  const id = hostId ?? activeSessionHostId();
  const local = id !== null && (useAppStore.getState().environments[id]?.isLocal ?? false);
  if (platform.revealFolder !== null && local) return platform.revealFolder(path);
  await api.revealFolder(path, hostId);
}

async function writeClipboard(text: string): Promise<boolean> {
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    toast.error("This window has no clipboard");
    return false;
  }
  try {
    await clipboard.writeText(text);
    return true;
  } catch (error: unknown) {
    notifyFailure("Could not copy", error);
    return false;
  }
}

export function copyText(text: string): void {
  void writeClipboard(text);
}

/** Copying `text`, and whether it was just copied: the 1.5 s tick a copy button shows in place of its icon. */
export function useCopy(text: string): [copied: boolean, copy: () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void writeClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return [copied, copy];
}

/**
 * The composer drains the draft store when its box takes focus, so putting text there is only half the job:
 * focusing the box makes the insertion visible instead of silent. It matches on the box's label because the
 * composer owns its markup; a miss just leaves the text waiting for the reader's next click.
 */
export function focusComposer(): void {
  document.querySelector<HTMLElement>('[aria-label="Message the agent"]')?.focus();
}

/** The open timelines' "show me the end" actions, by thread, so a notice above the composer can bring its request into view. */
const timelineEnds = new Map<string, () => void>();

/** Subscribes a timeline's scroll-to-the-end action; the returned function unsubscribes it. */
export function subscribeTimelineEnd(threadId: string, show: () => void): () => void {
  timelineEnds.set(threadId, show);
  return () => {
    if (timelineEnds.get(threadId) === show) timelineEnds.delete(threadId);
  };
}

/** Scrolls the thread's timeline to its end and focuses the waiting request card there, if it has one. */
export function scrollTimelineToEnd(threadId: string): void {
  timelineEnds.get(threadId)?.();
}

/** Attachments the host holds, as the composer takes them. */
async function downloadAll(threadId: string, ids: string[]) {
  const files = await Promise.all(ids.map((id) => api.downloadAttachment(threadId, id)));
  return files.map(({ attachment, blob }) => ({
    attachment,
    preview: attachment.mime.startsWith("image/") ? URL.createObjectURL(blob) : "",
  }));
}

/** Takes a message out of the queue on screen; the answer puts it back. */
function hideQueued(threadId: string, id: string) {
  return patchThreadStateOptimistic(threadId, (state) => ({ ...state, queued: state.queued.filter((item) => item.id !== id) }));
}

export function removeQueued(threadId: string, id: string): Promise<boolean> {
  return attempt("Could not remove the queued message", () => api.removeQueued(threadId, id), hideQueued(threadId, id));
}

/**
 * Takes a queued message out of the queue and puts it, with its files, back in the composer to be edited and sent
 * again. The files are fetched first, so a host that cannot send them leaves the message queued as it was.
 */
export async function editQueuedInComposer(threadId: string, message: QueuedMessage): Promise<void> {
  let putBack: (() => void) | null = null;
  await attempt(
    "Could not edit the queued message",
    async () => {
      const files = await downloadAll(threadId, message.attachments);
      putBack = hideQueued(threadId, message.id);
      await api.removeQueued(threadId, message.id);
      draftAgain(threadId, message.text, files);
      const target = message.handoff;
      if (target?.model) {
        useComposerDraft.getState().setHandoff(threadId, { ...target, model: target.model, effort: target.effort as Effort | null });
      }
    },
    () => putBack?.(),
  );
}

/** Puts a message's words and files in the composer. The files come back as chips, so the words lose their markers. */
function draftAgain(threadId: string, text: string, files: Awaited<ReturnType<typeof downloadAll>>): void {
  const draft = useComposerDraft.getState();
  const words = files.length === 0 ? text : withoutAttachments(text, files.map(({ attachment }) => attachment.name));
  draft.insert(threadId, { kind: "text", text: words });
  draft.insert(threadId, { kind: "files", files });
  focusComposer();
}

/** Cites a message, or the part of one that is selected, in the composer as a citation block. */
export function quoteMessage(threadId: string, text: string): void {
  const quoted = clipQuote(text);
  if (quoted.length === 0) return;
  useComposerDraft.getState().insert(threadId, { kind: "citation", text: quoted });
  focusComposer();
}

/** Draws a message in the conversation before the host has it; the answer takes it back out when the send fails. */
export function showPending(
  threadId: string,
  text: string,
  origin?: QueuedMessage["origin"],
  durable?: { commandId?: string; hostId?: string; durable?: boolean },
): () => void {
  if (text.trim().length === 0) return () => undefined;
  const id = usePendingSends.getState().add({
    threadId,
    text,
    origin,
    after: useAppStore.getState().details[threadId]?.entries.length ?? 0,
    ...durable,
  });
  return () => usePendingSends.getState().remove(threadId, [id]);
}

/** Puts a queued outbox row's document back where its writer is: the thread's composer, or Home's for a create. */
function restoreQueuedDoc(row: OutboxRow): void {
  const doc = row.doc as JSONContent | null;
  if (doc === null || typeof doc !== "object") return;
  const key = row.method === "threads.create" ? NEW_SESSION_DRAFT : row.threadId;
  if (key === null) return;
  useComposerDraft.getState().insert(key, { kind: "message", doc });
}

/**
 * Puts a refused outbox row's document back where its writer is, which may be a different thread than the composer
 * whose send drained the row: the composer on screen for the row's own thread, or that thread's saved draft. A session
 * start that never happened goes back to the box that starts a new session.
 */
export function restoreOutboxRowDoc(row: OutboxRow): void {
  const doc = row.doc as JSONContent | null;
  if (doc === null || typeof doc !== "object") return;
  const key = row.method === "threads.create" ? NEW_SESSION_DRAFT : row.threadId;
  if (key === null) return;
  if (useSelection.getState().threadId === row.threadId) {
    useComposerDraft.getState().insert(key, { kind: "message", doc });
    return;
  }
  const drafts = localDrafts();
  writeDraft(drafts, row.threadId, addToDraft(readDraft(drafts, row.threadId), doc.content ?? [], true));
}

/** The handlers a retry of a queued row runs with, none of them tied to one composer's in-flight state. */
function queuedRowHandlers(): ReplayHandlers {
  const afterFor = (row: OutboxRow) => {
    const detail = row.threadId === null ? undefined : useAppStore.getState().details[row.threadId];
    return preSendAfter(row, detail?.entries, detail?.entryTimestamps);
  };
  return {
    beforeSend: afterFor,
    onSent: (row, result, after) => {
      usePendingSends.getState().markDispatched(row.commandId, after ?? afterFor(row));
      if (row.method !== "threads.create" || row.provisionalKey === null) return;
      const created = result as ThreadSummary;
      if (useAppStore.getState().threads[created.id] === undefined) {
        useAppStore.getState().applyEnvironmentEvent(row.hostId, { type: "thread", seq: 0, thread: created });
      }
      const ownsHome = usePendingSends.getState().starting?.key === row.provisionalKey;
      usePendingSends.getState().land(row.provisionalKey, created.id);
      if (ownsHome && useSelection.getState().threadId === null) useSelection.getState().select(created.id);
    },
    onRefused: (row, error) => {
      usePendingSends.getState().removeByCommandId(row.commandId);
      restoreQueuedDoc(row);
      notifyFailure(row.method === "threads.create" ? "Could not start the session" : "Could not send the message", error);
    },
    onDeferred: (row, error) => {
      usePendingSends.getState().markError(row.commandId, messageOf(error));
    },
  };
}

/**
 * Deletes a queued offline send and puts its document back in the composer it came from, so nothing the user wrote
 * is lost by cancelling.
 */
export async function cancelQueuedSend(commandId: string): Promise<void> {
  const row = await removeOutbox(commandId);
  usePendingSends.getState().removeByCommandId(commandId);
  if (row !== null) restoreQueuedDoc(row);
}

/** Sends a queued offline row now, draining its host's outbox in order. */
export async function retryQueuedSend(commandId: string): Promise<void> {
  const row = (await listOutbox()).find((candidate) => candidate.commandId === commandId);
  if (row === undefined) return;
  await replayHost(row.hostId, queuedRowHandlers());
}

/**
 * Sends a retry of the message at `entryIndex` with the files it had, tagged so the chat says it was a retry rather
 * than showing the prefix the agent reads.
 */
async function sendRetry(
  threadId: string,
  entryIndex: number,
  text: string,
  origin: { model?: string; thinking?: string } = {},
): Promise<void> {
  const retry = { kind: "retry" as const, model: origin.model ?? null, thinking: origin.thinking ?? null };
  const takeBack = showPending(threadId, text, retry);
  try {
    await api.sendMessage({
      threadId,
      text,
      attachments: await api.entryAttachments(threadId, entryIndex),
      steer: false,
      origin: retry,
    });
  } catch (error) {
    takeBack();
    throw error;
  }
}

/** The turn each session was last asked to stop, by when that turn started, so the next turn is not taken for it. */
const useStops = create<Record<string, number | undefined>>()(() => ({}));

/** Whether the running turn was asked to stop and the agent has not ended it yet, which can take seconds. */
export function useStopping(threadId: string | null): boolean {
  const startedAt = useAppStore((store) => (threadId === null ? null : (store.details[threadId]?.state?.turnStartedAt ?? null)));
  const stopped = useStops((stops) => (threadId === null ? undefined : stops[threadId]));
  return startedAt !== null && stopped === startedAt;
}

/** Holds `threadId`'s conversation while it is on screen beside the selected one, which the main chat holds itself. */
export function useFollowThread(threadId: string | null): void {
  // The main chat releases its subscription when changing sessions, so this takes over one still shown here.
  const selected = useSelection((selection) => selection.threadId === threadId);
  useEffect(() => {
    if (threadId === null || selected) return;
    void loadThread(threadId);
    return () => {
      if (useSelection.getState().threadId !== threadId) releaseThread(threadId);
    };
  }, [selected, threadId]);
}

/** Stops the running turn. The contract's `threads.interrupt`, which every Stop uses. */
export async function interruptThread(threadId: string): Promise<void> {
  const startedAt = turnStart(threadId);
  if (startedAt !== null) useStops.setState({ [threadId]: startedAt });
  // Through `api` so the call routes to the session's owning host, not whichever connection is the default.
  await attempt("Could not stop the turn", () => api.interruptThread(threadId), () => {
    if (startedAt !== null) useStops.setState({ [threadId]: undefined });
  });
}

function turnStart(threadId: string): number | null {
  return useAppStore.getState().details[threadId]?.state?.turnStartedAt ?? null;
}

/** Summarizes `threadId` into a linked fresh session and selects it. Shared by the sidebar and cold-cache notice. */
export function continueFreshThread(threadId: string): Promise<boolean> {
  return attempt("Could not continue in a fresh session", async () => {
    const fresh = await api.continueFresh(threadId);
    useSelection.getState().select(fresh.id);
  });
}

/** Promote by ID so a turn ending during the click cannot send a second copy. */
export async function sendQueuedNow(threadId: string, message: QueuedMessage): Promise<void> {
  // The host keeps one for another agent in the queue until the session has moved there.
  if (message.handoff !== undefined) {
    await attempt("Could not send the queued message", () => api.sendQueued(threadId, message.id));
    return;
  }
  // Out of the queue first: a pending message whose words are still queued counts as shown there.
  const putBack = hideQueued(threadId, message.id);
  const origin = message.origin ?? (turnStart(threadId) !== null ? { kind: "steer" as const } : undefined);
  const takeBack = showPending(threadId, message.text, origin);
  await attempt("Could not send the queued message", () => api.sendQueued(threadId, message.id), () => {
    takeBack();
    putBack?.();
  });
}

/** The models this session can be retried with: the model option's other choices. */
export function otherModels(config: ConfigOption[]): { value: string; label: string }[] {
  const option =
    config.find((entry) => entry.category === "model") ??
    config.find((entry) => entry.id === "model") ??
    null;
  if (option === null) return [];
  return option.choices
    .filter(([value]) => value !== option.current && value !== "default")
    .map(([value, label]) => ({ value, label }));
}

/** Switches the model and resends the prompt, which is what "retry with another model" does. */
export async function retryWithModel(
  threadId: string,
  entryIndex: number,
  prompt: string,
  category: string,
  model: { value: string; label: string },
): Promise<void> {
  await attempt("Could not retry with that model", async () => {
    await api.setThreadOption(threadId, category, model.value);
    await sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, false), { model: model.label });
  });
}

/** Sends the turn's prompt again, framed so the agent knows it is a second attempt. */
export async function retryTurn(threadId: string, entryIndex: number, prompt: string): Promise<void> {
  await attempt("Could not retry the turn", () => sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, false)));
}

/** Raises `thought_level` one step, then resends the prompt. */
export async function retryWithHigherThinking(
  threadId: string,
  entryIndex: number,
  prompt: string,
  config: ConfigOption[],
): Promise<void> {
  const next = nextThinkingLevel(config);
  if (next.kind === "unsupported") {
    toast.error("This agent does not offer thinking levels");
    return;
  }
  if (next.kind === "at-max") {
    toast.info("Already at the highest thinking level");
    return;
  }
  await attempt("Could not raise the thinking level", async () => {
    await api.setThreadOption(threadId, next.level.category, next.level.value);
    await sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, true), { thinking: next.level.label });
    toast.success(`Resent with ${next.level.label} thinking`);
  });
}

/** Forks the session at `entryIndex`, which the host keeps along with everything before it. */
export async function forkFrom(threadId: string, entryIndex: number): Promise<void> {
  await attempt("Could not fork the session", async () => {
    const forked = await api.forkThread(threadId, entryIndex);
    useSelection.getState().select(forked.id);
  });
}

/**
 * Cuts the conversation back to before the turn this message started, puts the text back in the composer, and
 * restores the files too when asked. The conversation always loses those messages: the host truncates on every
 * `threads.rewind`, and `files` only decides whether the tree follows it back.
 */
export async function rewindToMessage(
  threadId: string,
  entryIndex: number,
  text: string,
  checkpoints: Checkpoint[],
  files: boolean,
): Promise<void> {
  const checkpoint = checkpointForEntry(checkpoints, entryIndex);
  if (!checkpoint) {
    toast.error("This turn has no checkpoint to rewind to");
    return;
  }
  await attempt("Could not rewind to this message", async () => {
    // The message's own files come first: the rewind removes the entry they belong to.
    const attached = await downloadAll(threadId, await api.entryAttachments(threadId, entryIndex));
    await api.rewindThread(threadId, checkpoint.ordinal, files);
    draftAgain(threadId, text, attached);
  });
}

/** Asks the agent to summarise the conversation so far, so the turn keeps fitting in its context. */
export async function compactThread(threadId: string): Promise<void> {
  await attempt("Could not compact the conversation", async () => {
    await api.compactThread(threadId);
    toast.success("Compacting the conversation");
  });
}

/** Takes an answered request off the card before the host confirms it. */
function hideRequest(threadId: string, id: string) {
  return patchThreadStateOptimistic(threadId, (state) => ({ ...state, pending: state.pending.filter((item) => item.id !== id) }));
}

/** The request being answered, read before the optimistic removal takes it out of the state. */
function pendingRequest(threadId: string, requestId: string): PendingRequest | null {
  return useAppStore.getState().details[threadId]?.state?.pending.find((item) => item.id === requestId) ?? null;
}

/**
 * Sending a normal message in place of a waiting question dismisses it: the question leaves the card and its
 * declined settled entry takes its place. Waiting permissions are left alone. Returns a rollback for a refused send.
 */
export function dismissPendingQuestions(threadId: string): () => void {
  const detail = useAppStore.getState().details[threadId];
  const state = detail?.state ?? null;
  const questions = state?.pending.filter((item) => item.kind === "question" && item.lasting !== true) ?? [];
  if (state === null || questions.length === 0) return () => undefined;
  const afterEntry = detail?.entries.length ?? 0;
  const takeBackRequests = patchThreadStateOptimistic(threadId, (current) => ({
    ...current,
    pending: current.pending.filter((item) => item.kind !== "question" || item.lasting === true),
  }));
  const takeBackSettled = questions.flatMap((request) => {
    const entry = settledQuestion(request, null, afterEntry);
    return entry === null ? [] : [useResolvedRequests.getState().settle(threadId, entry)];
  });
  return () => {
    takeBackRequests?.();
    for (const takeBack of takeBackSettled) takeBack();
  };
}

/**
 * Answers a request and keeps a settled card in the timeline where it stood, taken back out when the answer fails.
 * Both the card and the settled entry are drawn ahead of the host's answer, so the request never vanishes mid-read.
 */
function respondSettled(
  failure: string,
  threadId: string,
  requestId: string,
  entry: SettledRequest | null,
  work: () => Promise<unknown>,
): Promise<boolean> {
  const takeBackSettled = entry === null ? null : useResolvedRequests.getState().settle(threadId, entry);
  const takeBackRequest = hideRequest(threadId, requestId);
  return attempt(failure, work, () => {
    takeBackRequest?.();
    takeBackSettled?.();
  });
}

export function respondApproval(threadId: string, requestId: string, optionId: string | null): Promise<boolean> {
  const request = pendingRequest(threadId, requestId);
  const afterEntry = useAppStore.getState().details[threadId]?.entries.length ?? 0;
  return respondSettled(
    "Could not answer the request",
    threadId,
    requestId,
    request === null ? null : settledApproval(request, optionId, afterEntry),
    () => api.respondApproval(threadId, requestId, optionId),
  );
}

export function respondQuestion(
  threadId: string,
  requestId: string,
  answers: Record<string, string | string[] | boolean> | null,
): Promise<boolean> {
  const request = pendingRequest(threadId, requestId);
  const afterEntry = useAppStore.getState().details[threadId]?.entries.length ?? 0;
  return respondSettled(
    "Could not answer the question",
    threadId,
    requestId,
    request === null ? null : settledQuestion(request, answers, afterEntry),
    () => api.respondQuestion(threadId, requestId, answers),
  );
}
