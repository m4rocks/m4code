import { toast } from "sonner";
import { create } from "zustand";

import { useEditor } from "@/editor/editorStore";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { api } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { patchThreadOptimistic, patchThreadStateOptimistic, useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { clipQuote, useComposerDraft } from "@/composer/composerDraft";
import { buildRetryPrompt, nextThinkingLevel } from "./message/retry.logic";
import { checkpointForEntry } from "./timeline/timeline.logic";

/** Every host call the timeline's buttons make, with the failures turned into a toast instead of a crash. */

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One place for the "it did not work" toast, so every failed host call reads the same. */
export function notifyFailure(title: string, error: unknown): void {
  toast.error(title, { description: describe(error) });
}

export function openFile(path: string): void {
  // The editor pane can be collapsed; a location or a checkpoint is only useful with the pane showing.
  const layout = useShellLayout.getState();
  if (layout.split?.kind !== "editor") layout.openSplit({ kind: "editor" });
  useEditor.getState().open({ kind: "file", path });
}

export function copyText(text: string): void {
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    toast.error("This window has no clipboard");
    return;
  }
  void clipboard.writeText(text).catch((error: unknown) => notifyFailure("Could not copy", error));
}

/**
 * The composer drains the draft store when its box takes focus, so putting text there is only half the job:
 * focusing the box makes the insertion visible instead of silent. It matches on the box's label because the
 * composer owns its markup; a miss just leaves the text waiting for the reader's next click.
 */
export function focusComposer(): void {
  document.querySelector<HTMLElement>('[aria-label="Message the agent"]')?.focus();
}

/** Attachments the host holds, as the composer takes them. */
async function downloadAll(threadId: string, ids: string[]) {
  const files = await Promise.all(ids.map((id) => api.downloadAttachment(threadId, id)));
  return files.map(({ attachment, blob }) => ({
    attachment,
    preview: attachment.mime.startsWith("image/") ? URL.createObjectURL(blob) : "",
  }));
}

/**
 * Takes a queued message out of the queue and puts it, with its files, back in the composer to be edited and sent
 * again. The files are fetched first, so a host that cannot send them leaves the message queued as it was.
 */
export async function editQueuedInComposer(threadId: string, message: QueuedMessage): Promise<void> {
  try {
    const files = await downloadAll(threadId, message.attachments);
    const rollback = patchThreadStateOptimistic(threadId, (state) => ({
      ...state,
      queued: state.queued.filter((item) => item.id !== message.id),
    }));
    try {
      await api.removeQueued(threadId, message.id);
    } catch (error) {
      rollback?.();
      throw error;
    }
    const draft = useComposerDraft.getState();
    draft.insert(threadId, { kind: "text", text: message.text });
    draft.insert(threadId, { kind: "files", files });
    focusComposer();
  } catch (error) {
    notifyFailure("Could not edit the queued message", error);
  }
}

/** Cites a message, or the part of one that is selected, in the composer as a citation block. */
export function quoteMessage(threadId: string, text: string): void {
  const quoted = clipQuote(text);
  if (quoted.length === 0) return;
  useComposerDraft.getState().insert(threadId, { kind: "citation", text: quoted });
  focusComposer();
}

/** Draws a message in the conversation before the host has it; the answer takes it back out when the send fails. */
function showPending(threadId: string, text: string, origin: QueuedMessage["origin"]): () => void {
  if (text.trim().length === 0) return () => undefined;
  const id = usePendingSends.getState().add({
    threadId,
    text,
    origin,
    after: useAppStore.getState().details[threadId]?.entries.length ?? 0,
  });
  return () => usePendingSends.getState().remove(threadId, [id]);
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

/** Stops the running turn. The contract's `threads.interrupt`, which every Stop uses. */
export async function interruptThread(threadId: string): Promise<void> {
  const startedAt = useAppStore.getState().details[threadId]?.state?.turnStartedAt ?? null;
  if (startedAt !== null) useStops.setState({ [threadId]: startedAt });
  try {
    // Through `api` so the call routes to the session's owning host, not whichever connection is the default.
    await api.interruptThread(threadId);
  } catch (error) {
    if (startedAt !== null) useStops.setState({ [threadId]: undefined });
    notifyFailure("Could not stop the turn", error);
  }
}

/** Summarizes `threadId` into a linked fresh session and selects it. Shared by the sidebar and cold-cache notice. */
export async function continueFreshThread(threadId: string): Promise<boolean> {
  try {
    const fresh = await api.continueFresh(threadId);
    useSelection.getState().select(fresh.id);
    return true;
  } catch (error) {
    notifyFailure("Could not continue in a fresh session", error);
    return false;
  }
}

/** Promote by ID so a turn ending during the click cannot send a second copy. */
export async function sendQueuedNow(threadId: string, message: QueuedMessage): Promise<void> {
  const running = (useAppStore.getState().details[threadId]?.state?.turnStartedAt ?? null) !== null;
  // Out of the queue first: a pending message whose words are still queued counts as shown there.
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({
    ...state,
    queued: state.queued.filter((item) => item.id !== message.id),
  }));
  const takeBack = showPending(threadId, message.text, message.origin ?? (running ? { kind: "steer" } : undefined));
  try {
    await api.sendQueued(threadId, message.id);
  } catch (error) {
    takeBack();
    rollback?.();
    notifyFailure("Could not send the queued message", error);
  }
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
  try {
    await api.setThreadOption(threadId, category, model.value);
    await sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, false), { model: model.label });
  } catch (error) {
    notifyFailure("Could not retry with that model", error);
  }
}

/** Sends the turn's prompt again, framed so the agent knows it is a second attempt. */
export async function retryTurn(threadId: string, entryIndex: number, prompt: string): Promise<void> {
  try {
    await sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, false));
  } catch (error) {
    notifyFailure("Could not retry the turn", error);
  }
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
  try {
    await api.setThreadOption(threadId, next.level.category, next.level.value);
    await sendRetry(threadId, entryIndex, buildRetryPrompt(prompt, true), { thinking: next.level.label });
    toast.success(`Resent with ${next.level.label} thinking`);
  } catch (error) {
    notifyFailure("Could not raise the thinking level", error);
  }
}

/** Forks the session at `entryIndex`, which the host keeps along with everything before it. */
export async function forkFrom(threadId: string, entryIndex: number): Promise<void> {
  try {
    const forked = await api.forkThread(threadId, entryIndex);
    useSelection.getState().select(forked.id);
  } catch (error) {
    notifyFailure("Could not fork the session", error);
  }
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
  try {
    // The message's own files come first: the rewind removes the entry they belong to.
    const attached = await downloadAll(threadId, await api.entryAttachments(threadId, entryIndex));
    await api.rewindThread(threadId, checkpoint.ordinal, files);
    const draft = useComposerDraft.getState();
    draft.insert(threadId, { kind: "text", text });
    if (attached.length > 0) draft.insert(threadId, { kind: "files", files: attached });
    focusComposer();
  } catch (error) {
    notifyFailure("Could not rewind to this message", error);
  }
}

/** Asks the agent to summarise the conversation so far, so the turn keeps fitting in its context. */
export async function compactThread(threadId: string): Promise<void> {
  try {
    await api.compactThread(threadId);
    toast.success("Compacting the conversation");
  } catch (error) {
    notifyFailure("Could not compact the conversation", error);
  }
}

export async function renameThread(threadId: string, title: string): Promise<void> {
  const rollback = patchThreadOptimistic(threadId, { title });
  try {
    await api.renameThread(threadId, title);
  } catch (error) {
    rollback?.();
    notifyFailure("Could not rename the session", error);
  }
}

export async function respondApproval(
  threadId: string,
  requestId: string,
  optionId: string | null,
): Promise<void> {
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({
    ...state,
    pending: state.pending.filter((item) => item.id !== requestId),
  }));
  try {
    await api.respondApproval(threadId, requestId, optionId);
  } catch (error) {
    rollback?.();
    notifyFailure("Could not answer the request", error);
  }
}

export async function respondQuestion(
  threadId: string,
  requestId: string,
  answers: Record<string, string | string[] | boolean> | null,
): Promise<boolean> {
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({
    ...state,
    pending: state.pending.filter((item) => item.id !== requestId),
  }));
  try {
    await api.respondQuestion(threadId, requestId, answers);
    return true;
  } catch (error) {
    rollback?.();
    notifyFailure("Could not answer the question", error);
    return false;
  }
}
