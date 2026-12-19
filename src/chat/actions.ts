import { toast } from "sonner";

import { useEditor } from "@/editor/editorStore";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { api, call } from "@/runtime/api";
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

/**
 * Takes a queued message out of the queue and puts it, with its files, back in the composer to be edited and sent
 * again. The files are fetched first, so a host that cannot send them leaves the message queued as it was.
 */
export async function editQueuedInComposer(threadId: string, message: QueuedMessage): Promise<void> {
  try {
    const files = await Promise.all(message.attachments.map((id) => api.downloadAttachment(threadId, id)));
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
    draft.insert(threadId, {
      kind: "files",
      files: files.map(({ attachment, blob }) => ({
        attachment,
        preview: attachment.mime.startsWith("image/") ? URL.createObjectURL(blob) : "",
      })),
    });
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

/** Sends a retry, tagged so the chat says it was a retry rather than showing the prefix the agent reads. */
async function sendRetry(
  threadId: string,
  text: string,
  origin: { model?: string; thinking?: string } = {},
): Promise<void> {
  await api.sendMessage({
    threadId,
    text,
    attachments: [],
    steer: false,
    origin: { kind: "retry", model: origin.model ?? null, thinking: origin.thinking ?? null },
  });
}

/** Stops the running turn. The contract's `threads.interrupt`, which the composer's Stop uses too. */
export async function interruptThread(threadId: string): Promise<void> {
  try {
    await call<null>("threads.interrupt", { id: threadId });
  } catch (error) {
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

/**
 * Sends a queued message into the running turn now, as a steering message, and drops it from the queue. Its origin
 * goes with it, so a queued retry still reads as one (the host keeps only origins a client may give).
 */
export async function sendQueuedNow(threadId: string, message: QueuedMessage): Promise<void> {
  const { id, text, attachments, origin } = message;
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({
    ...state,
    queued: state.queued.filter((item) => item.id !== id),
  }));
  const pendingId = usePendingSends.getState().add({
    threadId,
    text,
    origin: origin ?? { kind: "steer" },
    after: useAppStore.getState().details[threadId]?.entries.length ?? 0,
  });
  try {
    await api.sendMessage({ threadId, text, attachments, steer: true, origin });
    await api.removeQueued(threadId, id);
  } catch (error) {
    usePendingSends.getState().remove(threadId, [pendingId]);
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
  prompt: string,
  category: string,
  model: { value: string; label: string },
): Promise<void> {
  try {
    await api.setThreadOption(threadId, category, model.value);
    await sendRetry(threadId, buildRetryPrompt(prompt, false), { model: model.label });
  } catch (error) {
    notifyFailure("Could not retry with that model", error);
  }
}

/** Sends the turn's prompt again, framed so the agent knows it is a second attempt. */
export async function retryTurn(threadId: string, prompt: string): Promise<void> {
  try {
    await sendRetry(threadId, buildRetryPrompt(prompt, false));
  } catch (error) {
    notifyFailure("Could not retry the turn", error);
  }
}

/** Raises `thought_level` one step, then resends the prompt. */
export async function retryWithHigherThinking(
  threadId: string,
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
    await sendRetry(threadId, buildRetryPrompt(prompt, true), { thinking: next.level.label });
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
    await api.rewindThread(threadId, checkpoint.ordinal, files);
    useComposerDraft.getState().insert(threadId, { kind: "text", text });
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
): Promise<void> {
  const rollback = patchThreadStateOptimistic(threadId, (state) => ({
    ...state,
    pending: state.pending.filter((item) => item.id !== requestId),
  }));
  try {
    await api.respondQuestion(threadId, requestId, answers);
  } catch (error) {
    rollback?.();
    notifyFailure("Could not answer the question", error);
  }
}
