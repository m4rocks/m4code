import { useEffect, useRef, useState } from "react";
import { ArrowUp, Loader2, Paperclip, Square } from "lucide-react";
import { toast } from "sonner";

import { useComposerDraft } from "@/chat/composerDraft";
import type { Attachment } from "@/protocol/Attachment";
import type { MenuRow, Trigger } from "./composer.logic";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";

import { AttachmentStrip } from "./AttachmentStrip";
import { ComposerMenu } from "./ComposerMenu";
import { ModelPicker } from "./ModelPicker";
import { GitChip } from "./GitChip";
import { PermissionChip } from "./PermissionChip";
import { ProjectChip } from "./ProjectChip";
import { newSessionPicker, threadPicker } from "./pickers";
import { appendAttachments, filesFromTransfer, uploadFiles } from "./attachments.logic";
import {
  clampIndex,
  detectTrigger,
  hasSendableContent,
  isBusy,
  localDrafts,
  mentionRows,
  modifierLabel,
  readDraft,
  replaceTrigger,
  resolveKeyIntent,
  slashRows,
  stepIndex,
  writeDraft,
} from "./composer.logic";
import { initialNewSession, type NewSessionDraft } from "./controls.logic";

/** Drafts survive a reload; a blocked storage just means no drafts. */
const drafts = localDrafts();

interface OpenMenu extends Trigger {
  index: number;
}

/**
 * The message box. With a `threadId` it sends to that session, or queues and steers while the session works.
 * With `null` it starts a new session in the chosen project and reports the new id through `onCreated`.
 */
export function Composer({
  threadId,
  onCreated,
}: {
  threadId: string | null;
  onCreated?: (id: string) => void;
}) {
  const summary = useAppStore((store) => (threadId === null ? undefined : store.threads[threadId]));
  const state = useAppStore((store) =>
    threadId === null ? null : (store.details[threadId]?.state ?? null),
  );
  const projects = useAppStore((store) => store.projects);
  const threads = useAppStore((store) => store.threads);
  const harnesses = useAppStore((store) => store.harnesses);
  const targetProjectId = useNewSessionTarget((store) => store.projectId);

  const [text, setText] = useState(() => readDraft(drafts, threadId));
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [mention, setMention] = useState<{ query: string; paths: string[] }>({ query: "", paths: [] });
  const [dragging, setDragging] = useState(false);
  // `null` fields follow the project or harness that is available right now, so a late `host.hello` still lands.
  const [picked, setPicked] = useState<Partial<NewSessionDraft>>({});

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // A ref as well as the state: two Enter presses can land before React has re-rendered the button to disabled.
  const sendingRef = useRef(false);

  const working = isBusy(summary?.status);
  const commands = state?.commands ?? [];

  const fallback = initialNewSession({
    projects,
    threads: Object.values(threads),
    harnesses,
    preferredProjectId: targetProjectId,
  });
  // The store names the project the next session starts in, so the list and the palette can aim this box.
  const knownTarget = projects.some((project) => project.id === targetProjectId) ? targetProjectId : null;
  const newSession: NewSessionDraft = {
    projectId: knownTarget ?? fallback.projectId,
    harness: picked.harness ?? fallback.harness,
    model: picked.model ?? fallback.model,
    effort: picked.effort ?? fallback.effort,
    permission: picked.permission ?? fallback.permission,
    worktree: picked.worktree ?? false,
  };

  // Mentions are searched in the session's folder; a new session has none yet, so the chosen project stands in.
  const project = projects.find((entry) => entry.id === newSession.projectId) ?? null;
  const cwd = summary?.cwd ?? project?.path ?? null;

  const mentionQuery = menu?.kind === "mention" ? menu.query : null;
  const rows: MenuRow[] =
    menu === null
      ? []
      : menu.kind === "slash"
        ? slashRows(commands, menu.query)
        : mentionRows(mention.query === menu.query ? mention.paths : [], menu.query);
  const highlighted = clampIndex(menu?.index ?? 0, rows.length);
  const canStart = threadId !== null || (newSession.projectId !== null && newSession.harness !== null);
  const canSend = hasSendableContent(text, attachments.length) && uploading === 0 && !sending && canStart;
  const modLabel = modifierLabel(typeof navigator === "undefined" ? "" : navigator.userAgent);

  // The box grows with the message up to a ceiling, then scrolls like any long field.
  useEffect(() => {
    const field = textareaRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 208)}px`;
  }, [text]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // `@` paths are searched on the host, so the query waits for a pause rather than one request per keystroke.
  useEffect(() => {
    if (mentionQuery === null || cwd === null) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .searchFiles(cwd, mentionQuery, 20)
        .then((paths) => {
          if (!cancelled) setMention({ query: mentionQuery, paths });
        })
        .catch(() => {
          if (!cancelled) setMention({ query: mentionQuery, paths: [] });
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, cwd]);

  const update = (next: string, caret: number) => {
    setText(next);
    writeDraft(drafts, threadId, next);
    const trigger = detectTrigger(next, caret);
    setMenu(trigger ? { ...trigger, index: 0 } : null);
  };

  const accept = (row: MenuRow) => {
    const caret = textareaRef.current?.selectionStart ?? text.length;
    const trigger = menu ?? detectTrigger(text, caret);
    if (!trigger) return;
    const next = replaceTrigger(text, trigger, row.insert);
    setText(next.text);
    writeDraft(drafts, threadId, next.text);
    setMenu(null);
    // The caret lands after the insert once the new value has painted.
    requestAnimationFrame(() => {
      const field = textareaRef.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(next.caret, next.caret);
    });
  };

  /** A quote or an edit-and-rewind from the timeline waits in the draft store until the box has focus. */
  const drainPending = () => {
    if (threadId === null) return;
    const pending = useComposerDraft.getState().take(threadId);
    if (!pending) return;
    const next = text.length === 0 ? pending : `${text}${pending}`;
    setText(next);
    writeDraft(drafts, threadId, next);
  };

  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    setUploading((count) => count + files.length);
    uploadFiles(files, api.uploadAttachment)
      .then((result) => {
        setAttachments((current) => appendAttachments(current, result.uploaded));
        if (result.failed.length > 0) {
          toast.error(
            result.failed.length === 1
              ? `Could not attach ${result.failed[0]}`
              : `Could not attach ${result.failed.length} files`,
            { description: "Files must be under 50 MB and the host must be reachable." },
          );
        }
      })
      .catch((error: unknown) => {
        toast.error("Could not attach the files", { description: messageOf(error) });
      })
      .finally(() => setUploading((count) => Math.max(0, count - files.length)));
  };

  const createSession = async (prompt: string, attachmentIds: string[]) => {
    if (!project) {
      toast.error("Pick a project first", { description: "A session runs inside a project folder." });
      return;
    }
    if (!newSession.harness) {
      toast.error("No harness can run", { description: "Enable one in Settings, or sign it in." });
      return;
    }
    if (!prompt) {
      // The host starts the session from its first message, so attachments alone have nothing to ride on.
      toast.error("Write the first message", { description: "A session starts from what you ask it." });
      return;
    }
    try {
      const created = await api.createThread({
        cwd: project.path,
        harness: newSession.harness,
        model: newSession.model,
        effort: newSession.effort,
        permission: newSession.permission,
        prompt,
        attachments: attachmentIds,
        parentId: null,
        side: false,
        worktree: newSession.worktree,
      });
      setText("");
      writeDraft(drafts, null, "");
      setAttachments([]);
      setMenu(null);
      useSelection.getState().select(created.id);
      onCreated?.(created.id);
    } catch (error) {
      toast.error("Could not start the session", { description: messageOf(error) });
    }
  };

  const submit = async (intent: "send" | "queue" | "steer") => {
    // Enter and the button both arrive here, so the guard lives here: a second Enter mid-flight would start a
    // second session, and one during an upload would send without the file it is waiting for.
    if (sendingRef.current || uploading > 0 || !canStart) return;
    const trimmed = text.trim();
    if (!hasSendableContent(trimmed, attachments.length)) return;
    const ids = attachments.map((attachment) => attachment.id);
    sendingRef.current = true;
    setSending(true);
    try {
      if (threadId === null) {
        await createSession(trimmed, ids);
        return;
      }
      await api.sendMessage({ threadId, text: trimmed, attachments: ids, steer: intent === "steer" });
      setText("");
      writeDraft(drafts, threadId, "");
      setAttachments([]);
      setMenu(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) {
      toast.error(intent === "steer" ? "Could not steer the turn" : "Could not send the message", {
        description: messageOf(error),
      });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.key === "Process";
    const keyPress = {
      key: event.key,
      shiftKey: event.shiftKey,
      modKey: event.metaKey || event.ctrlKey,
      working,
      composing,
      menu: menu !== null,
    };
    let intent = resolveKeyIntent(keyPress);
    // An open menu with nothing to offer gets out of the way instead of swallowing Enter.
    if (intent === "menu" && rows.length === 0) {
      intent = resolveKeyIntent({ ...keyPress, menu: false });
    }
    if (intent === "none" || intent === "newline") return;
    event.preventDefault();
    if (intent === "menu") {
      if (event.key === "Escape") setMenu(null);
      else if (event.key === "Enter" || event.key === "Tab") {
        const row = rows[highlighted];
        if (row) accept(row);
      } else if (menu) {
        setMenu({ ...menu, index: stepIndex(highlighted, event.key === "ArrowDown" ? 1 : -1, rows.length) });
      }
      return;
    }
    void submit(intent);
  };

  const pick = (patch: Partial<NewSessionDraft>) => {
    if (patch.projectId !== undefined) useNewSessionTarget.getState().set(patch.projectId);
    setPicked((current) => ({ ...current, ...patch }));
  };
  const picker =
    threadId === null
      ? newSessionPicker({ value: newSession, harnesses, onChange: pick })
      : threadPicker({ threadId, summary, state, harnesses });
  const permissionHarness = harnesses.find(
    (info) => info.harness === (threadId === null ? newSession.harness : (summary?.harness ?? null)),
  );

  const placeholder = "Ask anything…";

  return (
    // The box brings its own tooltip provider, so a pane that mounts it alone still gets working hints.
    <TooltipProvider delayDuration={200}>
      <div className="w-full px-4 pb-3">
        <div className="mx-auto w-full max-w-[840px]">
          <div
            onDragOver={(event) => {
              if (!Array.from(event.dataTransfer.types).includes("Files")) return;
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              addFiles(filesFromTransfer(event.dataTransfer));
            }}
            className={cn(
              "relative overflow-hidden rounded-[14px] border border-panel-border bg-card transition-colors",
              "focus-within:border-ring",
              dragging && "border-ring bg-accent/40",
            )}
          >
            {menu ? (
              <ComposerMenu
                kind={menu.kind}
                rows={rows}
                index={highlighted}
                onPick={accept}
                onHighlight={(index) => setMenu((current) => (current ? { ...current, index } : current))}
              />
            ) : null}

            <AttachmentStrip
              attachments={attachments}
              uploading={uploading}
              disabled={sending}
              onChange={setAttachments}
            />

            <textarea
              ref={textareaRef}
              value={text}
              rows={1}
              aria-label={threadId === null ? "First message" : "Message the agent"}
              role="combobox"
              aria-expanded={menu !== null}
              aria-controls={menu ? "composer-menu" : undefined}
              aria-activedescendant={menu && rows.length > 0 ? `composer-row-${highlighted}` : undefined}
              aria-autocomplete="list"
              placeholder={placeholder}
              onKeyDown={onKeyDown}
              onFocus={drainPending}
              onChange={(event) =>
                update(event.target.value, event.target.selectionStart ?? event.target.value.length)
              }
              onPaste={(event) => {
                const files = filesFromTransfer(event.clipboardData);
                if (files.length === 0) return;
                event.preventDefault();
                addFiles(files);
              }}
              className="block max-h-52 min-h-[22px] w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-[14px] leading-relaxed outline-none placeholder:text-muted-foreground"
            />

            {/* Wraps rather than shrinks: a narrow column would otherwise crush the chips into each other and push
                the send button out of the box. */}
            <div className="flex flex-wrap items-center gap-1.5 px-[10px] py-2">
              <ModelPicker picker={picker} disabled={sending} />

              <PermissionChip
                value={threadId === null ? newSession.permission : (summary?.permission ?? null)}
                allowed={permissionHarness?.permissions}
                disabled={sending}
                onPick={(permission) => {
                  if (threadId === null) {
                    pick({ permission });
                    return;
                  }
                  void api
                    .setThreadPermission(threadId, permission)
                    .catch((error: unknown) =>
                      toast.error("Could not change the permission mode", { description: messageOf(error) }),
                    );
                }}
              />

              {threadId === null ? (
                <ProjectChip
                  projects={projects}
                  value={newSession.projectId}
                  disabled={sending}
                  onPick={(projectId) => pick({ projectId, worktree: false })}
                />
              ) : null}

              <GitChip
                cwd={cwd}
                worktree={threadId === null ? newSession.worktree : (summary?.worktree ?? null)}
                onWorktree={threadId === null ? (worktree) => pick({ worktree }) : undefined}
                disabled={sending}
              />

              <button
                type="button"
                aria-label="Attach files"
                title="Attach files, or paste and drop them"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
                className="ms-auto inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                <Paperclip className="size-[15px]" aria-hidden="true" />
              </button>

              {working && threadId !== null ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Stop the turn"
                      onClick={() =>
                        void api.interruptThread(threadId).catch((cause: unknown) => {
                          toast.error("Could not stop the turn", { description: messageOf(cause) });
                        })
                      }
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-destructive-subtle-border bg-destructive-solid text-destructive-solid-foreground outline-none transition-colors hover:bg-destructive-solid-hover focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <Square aria-hidden className="size-3 fill-current" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Esc in the session also stops it</TooltipContent>
                </Tooltip>
              ) : null}

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={working ? "Queue message" : threadId === null ? "Start the session" : "Send message"}
                    aria-busy={sending || undefined}
                    disabled={!canSend}
                    onClick={() => void submit(working ? "queue" : "send")}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground outline-none transition-colors hover:bg-primary-hover focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30"
                  >
                    {sending ? (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ArrowUp className="size-4" aria-hidden="true" />
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {working ? `Enter queues · ${modLabel}Enter steers` : "Send · Enter"}
                </TooltipContent>
              </Tooltip>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                addFiles(files);
              }}
            />
          </div>

          {uploading > 0 ? (
            <p className="mt-1 px-1 text-xs text-subtle-foreground" role="status">
              Uploading {uploading} {uploading === 1 ? "file" : "files"} before sending.
            </p>
          ) : null}
        </div>
      </div>
    </TooltipProvider>
  );
}
