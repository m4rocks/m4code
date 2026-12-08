import { toast } from "sonner";

import { useEditor } from "@/editor/editorStore";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useShellLayout } from "@/shell/layout";

import { quoteBlock, useComposerDraft } from "./composerDraft";
import { buildRetryPrompt, nextThinkingLevel } from "./retry.logic";
import { checkpointForEntry } from "./timeline.logic";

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
  if (!layout.editorOpen) layout.toggleEditor();
  useEditor.getState().open({ kind: "file", path });
}

export function openCheckpoint(threadId: string, ordinal: number): void {
  const layout = useShellLayout.getState();
  if (!layout.editorOpen) layout.toggleEditor();
  useEditor.getState().open({ kind: "checkpoint", threadId, ordinal });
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
function focusComposer(): void {
  document
    .querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')
    ?.focus();
}

export function quoteMessage(threadId: string, text: string): void {
  const block = quoteBlock(text);
  if (block.length === 0) return;
  useComposerDraft.getState().insert(threadId, block);
  focusComposer();
}

async function send(threadId: string, text: string): Promise<void> {
  await api.sendMessage({ threadId, text, attachments: [], steer: false });
}

/** Sends the turn's prompt again, framed so the agent knows it is a second attempt. */
export async function retryTurn(threadId: string, prompt: string): Promise<void> {
  try {
    await send(threadId, buildRetryPrompt(prompt, false));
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
    await send(threadId, buildRetryPrompt(prompt, true));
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
    useComposerDraft.getState().insert(threadId, text);
    focusComposer();
  } catch (error) {
    notifyFailure("Could not rewind to this message", error);
  }
}

/** Cuts the conversation back to before a turn, restoring the tree when asked. The messages after it always go. */
export async function rewindToCheckpoint(
  threadId: string,
  ordinal: number,
  files: boolean,
): Promise<void> {
  try {
    await api.rewindThread(threadId, ordinal, files);
    toast.success(files ? "Rewound, files restored" : "Rewound, files kept");
  } catch (error) {
    notifyFailure("Could not rewind to this turn", error);
  }
}

export async function interruptTurn(threadId: string): Promise<void> {
  try {
    await api.interruptThread(threadId);
  } catch (error) {
    notifyFailure("Could not interrupt the turn", error);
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

/** Ends the agent process behind a session. The conversation stays on disk; the next message starts it again. */
export async function stopAgent(threadId: string): Promise<void> {
  try {
    await api.stopThread(threadId);
    toast.success("Agent stopped");
  } catch (error) {
    notifyFailure("Could not stop the agent", error);
  }
}

export async function reviewThread(threadId: string): Promise<void> {
  try {
    const reviewer = await api.reviewThread(threadId);
    toast.success("Reviewer started", { description: reviewer.title });
  } catch (error) {
    notifyFailure("Could not start a review", error);
  }
}

export async function renameThread(threadId: string, title: string): Promise<void> {
  try {
    await api.renameThread(threadId, title);
  } catch (error) {
    notifyFailure("Could not rename the session", error);
  }
}

export async function respondApproval(
  threadId: string,
  requestId: string,
  optionId: string | null,
): Promise<void> {
  try {
    await api.respondApproval(threadId, requestId, optionId);
  } catch (error) {
    notifyFailure("Could not answer the request", error);
  }
}

export async function respondQuestion(
  threadId: string,
  requestId: string,
  answers: Record<string, string | string[] | boolean> | null,
): Promise<void> {
  try {
    await api.respondQuestion(threadId, requestId, answers);
  } catch (error) {
    notifyFailure("Could not answer the question", error);
  }
}
