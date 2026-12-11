import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor, JSONContent } from "@tiptap/react";
import { ArrowUp, Clock, CornerDownRight, Paperclip, Square } from "lucide-react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import { ModelPicker } from "@/components/ModelPicker";
import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { useModifierHeld } from "@/hooks/useModifierHeld";
import { rememberSentImages } from "@/composer/sentImages";
import type { CodeSymbol } from "@/protocol/CodeSymbol";
import type { MenuRow } from "./composer.logic";
import { api } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { patchThreadOptimistic, useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { Spinner } from "@/ui/spinner";

import { ComposerMenu } from "./ComposerMenu";
import { ComposerNotice, SessionStatusNotice } from "./ComposerNotice";
import { DeviceChip } from "./chips/DeviceChip";
import { GitChip } from "./chips/GitChip";
import { PermissionChip } from "./chips/PermissionChip";
import { ProjectChip } from "./chips/ProjectChip";
import { newSessionPicker, threadPicker } from "./chips/pickers";
import { filesFromTransfer, isImageFile, uploadFiles } from "./attachments.logic";
import {
  MessageEditor,
  addToDraft,
  attachmentNodes,
  nextImageNumber,
  draftContent,
  type EditorTrigger,
  type MessageEditorHandle,
} from "./editor/MessageEditor";
import {
  clampIndex,
  hasSendableContent,
  isBusy,
  localDrafts,
  mentionRows,
  modifierLabel,
  parseMention,
  readDraft,
  resolveKeyIntent,
  commandsFor,
  slashRows,
  stepIndex,
  writeDraft,
} from "./composer.logic";
import { readSetting, settingChoice } from "@/settings/settings.logic";

import { defaultEffort, initialNewSession, type NewSessionDraft } from "./controls.logic";

/** Drafts survive a reload; a blocked storage just means no drafts. */
const drafts = localDrafts();

interface OpenMenu extends EditorTrigger {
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
  const allProjects = useAppStore((store) => store.projects);
  // Existing sessions don't need to re-render whenever unrelated sessions change in the sidebar.
  const allThreads = useAppStore((store) => (threadId === null ? store.threads : null));
  const allHarnesses = useAppStore((store) => store.harnesses);
  const environments = useAppStore((store) => store.environments);
  const threadHosts = useAppStore((store) => store.threadHosts);
  const primaryHostId = useAppStore((store) => store.primaryHostId);
  const targetProjectId = useNewSessionTarget((store) => store.projectId);
  const targetHostPref = useNewSessionTarget((store) => store.hostId);

  const orderedEnvironments = Object.values(environments).sort(
    (a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name),
  );
  const targetHostId =
    threadId !== null
      ? (threadHosts[threadId] ?? primaryHostId)
      : targetHostPref !== null && environments[targetHostPref] !== undefined
        ? targetHostPref
        : (primaryHostId ?? orderedEnvironments.find((env) => env.status === "open")?.id ?? orderedEnvironments[0]?.id ?? null);
  const targetEnv = targetHostId !== null ? environments[targetHostId] : undefined;
  // Strictly use the target device's own projects and harnesses so unavailable harnesses/models never appear.
  const projects = targetEnv ? targetEnv.projects : allProjects;
  const harnesses = targetEnv ? targetEnv.harnesses : allHarnesses;
  const settings = useAppStore((s) => (targetHostId !== null ? s.environments[targetHostId]?.settings : null) ?? s.settings);

  useEffect(() => {
    if (threadId === null && targetHostId !== null) {
      useAppStore.getState().setActiveSessionHost(targetHostId);
    }
  }, [threadId, targetHostId]);

  // The saved draft seeds the editor once; after that the editor holds the text and this only tracks emptiness.
  const [initial] = useState(() => draftContent(readDraft(drafts, threadId)));
  const [empty, setEmpty] = useState(initial === undefined);
  const [isSlash, setIsSlash] = useState(false);
  const [attachmentCount, setAttachmentCount] = useState(0);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [found, setFound] = useState<{ query: string; paths: string[]; symbols: CodeSymbol[] }>({
    query: "",
    paths: [],
    symbols: [],
  });
  const [dragging, setDragging] = useState(false);
  // `null` fields follow the project or harness that is available right now, so a late `host.hello` still lands.
  const [picked, setPicked] = useState<Partial<NewSessionDraft>>({});

  const editorRef = useRef<MessageEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // A ref as well as the state: two Enter presses can land before React has re-rendered the button to disabled.
  const sendingRef = useRef(false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftDirtyRef = useRef(false);

  const flushDraft = () => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (!draftDirtyRef.current) return;
    draftDirtyRef.current = false;
    const box = editorRef.current;
    if (box === null) return;
    writeDraft(drafts, threadId, box.isEmpty() ? "" : JSON.stringify(box.json()));
  };

  useEffect(() => {
    const box = editorRef.current;
    return () => {
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (draftDirtyRef.current && box !== null) {
        draftDirtyRef.current = false;
        writeDraft(drafts, threadId, box.isEmpty() ? "" : JSON.stringify(box.json()));
      }
    };
  }, [threadId]);

  const scheduleDraftSave = (isEmpty: boolean) => {
    if (isEmpty) {
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      draftDirtyRef.current = false;
      writeDraft(drafts, threadId, "");
      return;
    }
    draftDirtyRef.current = true;
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      if (!draftDirtyRef.current) return;
      draftDirtyRef.current = false;
      const box = editorRef.current;
      if (box !== null) {
        writeDraft(drafts, threadId, box.isEmpty() ? "" : JSON.stringify(box.json()));
      }
    }, 250);
  };

  const working = isBusy(summary?.status);
  // From the press until the host reports the turn, the sent message is still pending: the button turns into Stop
  // straight away rather than when the agent has loaded.
  const sentPending = usePendingSends((state) => threadId !== null && (state.byThread[threadId]?.length ?? 0) > 0);
  const followUp = settingChoice(settings, "follow_up", ["queue", "steer"] as const, "queue");

  const fallback: NewSessionDraft =
    threadId === null
      ? initialNewSession({
          projects,
          threads: targetEnv ? Object.values(targetEnv.threads) : Object.values(allThreads ?? {}),
          harnesses,
          preferredProjectId: targetProjectId,
          permission: readSetting(settings, "new_session.permission_mode"),
        })
      : {
          projectId: null,
          harness: null,
          model: null,
          effort: null,
          permission: null,
          worktree: false,
          worktreeName: null,
          worktreeBase: "main",
        };
  // The store names the project the next session starts in, so the list and the palette can aim this box.
  const knownTarget =
    threadId === null && projects.some((project) => project.id === targetProjectId) ? targetProjectId : null;
  const newSession: NewSessionDraft = {
    projectId: knownTarget ?? fallback.projectId,
    harness: picked.harness ?? fallback.harness,
    model: picked.model ?? fallback.model,
    effort:
      threadId !== null
        ? null
        : (picked.effort ??
          fallback.effort ??
          defaultEffort(
            harnesses.find((info) => info.harness === (picked.harness ?? fallback.harness)),
            readSetting(settings, "new_session.effort"),
          )),
    permission: picked.permission ?? fallback.permission,
    worktree: picked.worktree ?? false,
    worktreeName: picked.worktreeName ?? null,
    worktreeBase: picked.worktreeBase ?? "main",
  };

  const rawStaged = useComposerDraft((store) => (threadId === null ? null : (store.handoff[threadId] ?? null)));
  const staged = rawStaged !== null && summary !== undefined && rawStaged.harness !== summary.harness ? rawStaged : null;
  const effectiveHarness = threadId === null ? newSession.harness : (staged?.harness ?? summary?.harness ?? null);
  const activeHarnessInfo = harnesses.find((info) => info.harness === effectiveHarness);
  // Steering a staged cross-harness handoff stops the running turn and hands off directly, whatever the harness.
  const canSteer = staged !== null || (activeHarnessInfo?.steering ?? "interruptRestart") !== "queueOnly";
  const steeringReason = staged !== null ? null : (activeHarnessInfo?.steeringReason ?? null);
  const primaryFollowUp: "queue" | "steer" = !canSteer || isSlash ? "queue" : followUp;
  // While the command key is held the button shows, and does, what Mod+Enter would: the other of queue and steer.
  const modHeld = useModifierHeld();
  const buttonFollowUp: "queue" | "steer" =
    modHeld && canSteer && !isSlash ? (primaryFollowUp === "steer" ? "queue" : "steer") : primaryFollowUp;

  const commands = commandsFor(
    staged !== null ? undefined : state?.commands,
    harnesses,
    effectiveHarness,
  );

  // Mentions are searched in the session's folder; a new session has none yet, so the chosen project stands in.
  const project = threadId === null ? (projects.find((entry) => entry.id === newSession.projectId) ?? null) : null;
  const cwd = summary?.cwd ?? project?.path ?? null;

  const mentionQuery = menu?.kind === "mention" ? menu.query : null;
  // Other sessions the `@` menu can name: built only while the mention menu is actually open.
  const sessions =
    menu?.kind === "mention"
      ? Object.values(useAppStore.getState().threads)
          .filter((thread) => thread.id !== threadId && !thread.side)
          .map((thread) => ({
            id: thread.id,
            title: thread.title,
            project: projects.find((entry) => entry.id === thread.projectId)?.name ?? "",
          }))
      : [];
  const rows: MenuRow[] =
    menu === null
      ? []
      : menu.kind === "slash"
        ? slashRows(commands, menu.query)
        : mentionRows({
            query: menu.query,
            paths: found.query === menu.query ? found.paths : [],
            symbols: found.query === menu.query ? found.symbols : [],
            sessions,
          });
  const highlighted = clampIndex(menu?.index ?? 0, rows.length);
  const canStart = threadId !== null || (newSession.projectId !== null && newSession.harness !== null);
  // One button: Stop while the turn runs and there is nothing to send, and Queue or Steer once there is.
  const stoppable = threadId !== null && (working || sentPending) && empty && attachmentCount === 0 && uploading === 0;
  const canSend = (!empty || attachmentCount > 0) && uploading === 0 && (threadId !== null || !sending) && canStart;
  const modLabel = modifierLabel(typeof navigator === "undefined" ? "" : navigator.userAgent);

  // `@` paths and symbols are searched on the host, so the query waits for a pause rather than one request per key.
  useEffect(() => {
    if (mentionQuery === null || cwd === null) return;
    let cancelled = false;
    const parsed = parseMention(mentionQuery);
    const timer = setTimeout(() => {
      const search =
        parsed.kind === "symbol"
          ? parsed.name === ""
            ? Promise.resolve({ paths: [], symbols: [] })
            : (targetHostId
                ? api.searchSymbols(cwd, parsed.name, 20, targetHostId)
                : api.searchSymbols(cwd, parsed.name, 20)
              ).then((symbols) => ({ paths: [], symbols }))
          : (targetHostId
              ? api.searchFiles(cwd, parsed.path, 20, targetHostId)
              : api.searchFiles(cwd, parsed.path, 20)
            ).then((paths) => ({ paths, symbols: [] }));
      search
        .then((result) => {
          if (!cancelled) setFound({ query: mentionQuery, ...result });
        })
        .catch(() => {
          if (!cancelled) setFound({ query: mentionQuery, paths: [], symbols: [] });
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, cwd, targetHostId]);

  const accept = (row: MenuRow) => {
    if (menu === null) return;
    editorRef.current?.pick(menu, row.insert);
    setMenu(null);
  };

  /**
   * A citation, an edit-and-rewind or a file from the editor's tree waits in the draft store for this box, which takes
   * it as soon as it is there: when it arrives, or when the box shows up. The box for a new session has a key of its own.
   */
  const draftKey = threadId ?? NEW_SESSION_DRAFT;
  const drainPending = useCallback(() => {
    const box = editorRef.current;
    if (box === null || (useComposerDraft.getState().pending[draftKey]?.length ?? 0) === 0) return;
    box.receive(useComposerDraft.getState().take(draftKey));
  }, [draftKey]);
  useEffect(() => {
    drainPending();
    return useComposerDraft.subscribe(drainPending);
  }, [drainPending]);

  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    // The upload outlives a switch to another session: what it brings back belongs to this one.
    const startedOn = threadId;
    setUploading((count) => count + files.length);
    uploadFiles(files, (file) => api.uploadAttachment(file, targetHostId))
      .then((result) => {
        const box = editorRef.current;
        if (box === null) {
          // This composer is gone; the files wait in its session's draft, without a picture that would not outlive it.
          const chips = attachmentNodes(
            result.uploaded.map(({ attachment }) => ({ attachment, preview: "" })),
            nextImageNumber(draftContent(readDraft(drafts, startedOn))),
          );
          if (chips.length > 0) writeDraft(drafts, startedOn, addToDraft(readDraft(drafts, startedOn), chips, false));
        } else {
          box.attach(
            result.uploaded.map(({ attachment, file }) => ({
              attachment,
              // The picture comes from the file on this device, so the host never sends the bytes back.
              preview: isImageFile(file) ? URL.createObjectURL(file) : "",
            })),
          );
        }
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

  const cleared = () => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    draftDirtyRef.current = false;
    editorRef.current?.clear();
    writeDraft(drafts, threadId, "");
    setEmpty(true);
    setIsSlash(false);
    setAttachmentCount(0);
    setMenu(null);
  };

  const createSession = async (prompt: string, attachmentIds: string[], doc: JSONContent) => {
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
      const payload = {
        cwd: project.path,
        harness: newSession.harness,
        model: newSession.model,
        effort: newSession.effort,
        permission: newSession.permission,
        prompt,
        attachments: attachmentIds,
        parentId: null,
        side: false,
        worktree: newSession.worktree && newSession.worktreeName === null,
        ...(newSession.worktreeName === null
          ? {}
          : { worktreeName: newSession.worktreeName, worktreeBase: newSession.worktreeBase }),
      };
      const created = targetHostId ? await api.createThread(payload, targetHostId) : await api.createThread(payload);
      rememberSentImages(created.id, doc);
      if (targetHostId !== null) {
        useAppStore.getState().applyEnvironmentEvent(targetHostId, { type: "thread", seq: 0, thread: created });
      }
      cleared();
      // The first message shows at once; the host adds its own entry once the new session's agent has started.
      usePendingSends.getState().add({ threadId: created.id, text: prompt, after: 0 });
      useSelection.getState().select(created.id);
      onCreated?.(created.id);
    } catch (error) {
      toast.error("Could not start the session", { description: messageOf(error) });
    }
  };

  const submit = async (intent: "send" | "queue" | "steer") => {
    // Enter and the button both arrive here: guard duplicate session creation on home and in-flight uploads, while
    // existing sessions clear optimistically so you can queue the next message immediately without waiting.
    const box = editorRef.current;
    if (box === null || uploading > 0 || !canStart) return;
    if (threadId === null && sendingRef.current) return;
    const text = box.markdown();
    const ids = box.attachmentIds();
    if (!hasSendableContent(text, ids.length)) return;
    // The message as typed, chips and all, so a refusal can put it back.
    const sent = box.json();
    if (threadId === null) {
      sendingRef.current = true;
      setSending(true);
      try {
        await createSession(text, ids, sent);
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }
    const handoff = staged;
    // Immediate handoffs (idle, or steering to replace a running turn) switch the chip right away; a queued handoff
    // keeps the current harness visible until the running turn finishes and the host publishes the move.
    const rollbackHandoff =
      handoff !== null && (!working || intent === "steer")
        ? patchThreadOptimistic(threadId, {
            harness: handoff.harness,
            model: handoff.model,
            effort: handoff.effort,
          })
        : null;
    if (handoff !== null) {
      useComposerDraft.getState().setHandoff(threadId, null);
    }
    rememberSentImages(threadId, sent);
    cleared();
    requestAnimationFrame(() => editorRef.current?.focus());
    // Shown in the conversation now, not when the session gets to it (`pendingSends.ts`).
    const pendingId =
      text.trim().length > 0
        ? usePendingSends.getState().add({
            threadId,
            text,
            after: useAppStore.getState().details[threadId]?.entries.length ?? 0,
          })
        : null;
    try {
      await api.sendMessage({
        threadId,
        text,
        attachments: ids,
        steer: intent === "steer",
        ...(handoff !== null
          ? { handoff: { harness: handoff.harness, model: handoff.model, effort: handoff.effort } }
          : {}),
      });
    } catch (error) {
      rollbackHandoff?.();
      if (handoff !== null) useComposerDraft.getState().setHandoff(threadId, handoff);
      if (pendingId !== null) usePendingSends.getState().remove(threadId, [pendingId]);
      // The box cleared before the host answered; a message it refused comes back so nothing typed is lost. A
      // composer the user switched away from is gone, so the message waits in its session's draft instead.
      const back = editorRef.current;
      if (back !== null) back.restore(sent);
      else if (useSelection.getState().threadId === threadId) {
        // The session is back on screen in a new composer, which read its draft when it mounted: hand the text over
        // the way the timeline does, to land when the box has focus.
        useComposerDraft.getState().insert(threadId, { kind: "text", text });
      } else writeDraft(drafts, threadId, addToDraft(readDraft(drafts, threadId), sent.content ?? [], true));
      toast.error(intent === "steer" ? "Could not steer the turn" : "Could not send the message", {
        description: messageOf(error),
      });
    }
  };

  /** Every key reaches this first: the open menu takes its keys, Enter sends or queues, the rest is the editor's. */
  const onKeyDown = (event: KeyboardEvent, editor: Editor): boolean => {
    const composing = event.isComposing || event.key === "Process";
    const keyPress = {
      key: event.key,
      shiftKey: event.shiftKey,
      modKey: event.metaKey || event.ctrlKey,
      working,
      followUp,
      isSlash: editor.getText().trimStart().startsWith("/"),
      canSteer,
      composing,
      menu: menu !== null,
    };
    // Esc stops the turn from the box too, where the focus usually is; an open menu takes it first.
    if (event.key === "Escape" && !event.repeat && !composing && menu === null && threadId !== null && (working || sentPending)) {
      event.preventDefault();
      void api.interruptThread(threadId).catch((cause: unknown) => {
        toast.error("Could not stop the turn", { description: messageOf(cause) });
      });
      return true;
    }
    let intent = resolveKeyIntent(keyPress);
    // An open menu with nothing to offer gets out of the way instead of swallowing Enter.
    if (intent === "menu" && rows.length === 0) {
      intent = resolveKeyIntent({ ...keyPress, menu: false });
    }
    if (intent === "none") return false;
    // Shift+Enter is the editor's own Enter: a new list item, a line in code, else a new paragraph. A hard break would
    // keep the next line inside the paragraph, where typing `* ` or `1. ` cannot start a list.
    if (intent === "newline") {
      event.preventDefault();
      editor.commands.first(({ commands }) => [
        () => commands.newlineInCode(),
        () => commands.splitListItem("listItem"),
        () => commands.createParagraphNear(),
        () => commands.liftEmptyBlock(),
        () => commands.splitBlock(),
      ]);
      return true;
    }
    // Inside a code block Enter is a new line, as in any editor; Mod+Enter still sends.
    if (intent !== "menu" && editor.isActive("codeBlock") && !keyPress.modKey) return false;
    event.preventDefault();
    if (intent === "menu") {
      if (event.key === "Escape") setMenu(null);
      else if (event.key === "Enter" || event.key === "Tab") {
        const row = rows[highlighted];
        if (row) accept(row);
      } else if (menu) {
        setMenu({ ...menu, index: stepIndex(highlighted, event.key === "ArrowDown" ? 1 : -1, rows.length) });
      }
      return true;
    }
    void submit(intent === "send" && working ? primaryFollowUp : intent);
    return true;
  };

  const pick = (patch: Partial<NewSessionDraft>) => {
    if (patch.projectId !== undefined) useNewSessionTarget.getState().set(patch.projectId, targetHostId);
    setPicked((current) => ({ ...current, ...patch }));
  };
  const pickDevice = (nextHostId: string) => {
    if (nextHostId === targetHostId) return;
    useNewSessionTarget.getState().setHost(nextHostId);
    setPicked({});
  };
  const picker =
    threadId === null
      ? newSessionPicker({
          value: newSession,
          harnesses,
          onChange: pick,
          defaults: {
            effort: readSetting(settings, "new_session.effort"),
            permission: readSetting(settings, "new_session.permission_mode"),
          },
        })
      : threadPicker({
          threadId,
          summary,
          state,
          harnesses,
          staged,
          onStageHandoff: (next) => useComposerDraft.getState().setHandoff(threadId, next),
        });
  const permissionHarness = activeHarnessInfo;

  const placeholder = "Ask anything…";

  return (
    // The box brings its own tooltip provider, so a pane that mounts it alone still gets working hints.
    <TooltipProvider delayDuration={200}>
      <div className="w-full px-4 pb-4">
        <div className="mx-auto w-full max-w-3xl">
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
              "relative rounded-[14px] border border-panel-border bg-card transition-colors",
              "focus-within:border-ring",
              dragging && "border-ring bg-accent/40",
            )}
          >
            {menu ? (
              <ComposerMenu
                kind={menu.kind}
                symbols={menu.kind === "mention" && menu.query.startsWith("#")}
                rows={rows}
                index={highlighted}
                onPick={accept}
                onHighlight={(index) => setMenu((current) => (current ? { ...current, index } : current))}
              />
            ) : null}

            {threadId !== null ? <SessionStatusNotice thread={summary} /> : null}

            {staged && threadId !== null ? (
              <ComposerNotice
                icon={<HarnessLogo harness={staged.harness} className="size-3" />}
                onDismiss={() => {
                  useComposerDraft.getState().setHandoff(threadId, null);
                  editorRef.current?.focus();
                }}
                dismissLabel="Cancel handoff"
              >
                Next message hands off to <span className="font-medium text-foreground">{picker.modelName}</span>
              </ComposerNotice>
            ) : null}

            {uploading > 0 ? (
              <ComposerNotice icon={<Spinner />}>
                Uploading {uploading} {uploading === 1 ? "file" : "files"} before sending
              </ComposerNotice>
            ) : null}

            <MessageEditor
              ref={editorRef}
              label={threadId === null ? "First message" : "Message the agent"}
              placeholder={placeholder}
              initial={initial}
              onChange={(isEmpty, attachments) => {
                setEmpty(isEmpty);
                setAttachmentCount(attachments);
                setIsSlash(!isEmpty && (editorRef.current?.markdown().trimStart().startsWith("/") ?? false));
                scheduleDraftSave(isEmpty);
              }}
              onTrigger={(trigger) =>
                setMenu((current) =>
                  trigger === null
                    ? null
                    : { ...trigger, index: current?.kind === trigger.kind && current.from === trigger.from ? current.index : 0 },
                )
              }
              onKeyDown={onKeyDown}
              onFiles={addFiles}
              onFocus={drainPending}
              onBlur={flushDraft}
            />

            {/* Wraps rather than shrinks: a narrow column would otherwise crush the chips into each other and push
                the send button out of the box. */}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <ModelPicker picker={picker} />

              <PermissionChip
                value={threadId === null ? newSession.permission : (summary?.permission ?? null)}
                allowed={permissionHarness?.permissions}
                onPick={(permission) => {
                  if (threadId === null) {
                    pick({ permission });
                    return;
                  }
                  const rollback = patchThreadOptimistic(threadId, { permission });
                  void api.setThreadPermission(threadId, permission).catch((error: unknown) => {
                    rollback?.();
                    toast.error("Could not change the permission mode", { description: messageOf(error) });
                  });
                }}
              />

              <div className="ms-auto flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Attach files"
                  title="Attach files, or paste and drop them"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <Paperclip className="size-[18px]" aria-hidden="true" />
                </button>

              {stoppable ? (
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
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-destructive-subtle-border bg-destructive-solid text-destructive-solid-foreground outline-none transition-colors hover:bg-destructive-solid-hover focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <Square aria-hidden className="size-[14px] fill-current" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Stop · Esc in the session</TooltipContent>
                </Tooltip>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={
                        working
                          ? buttonFollowUp === "steer"
                            ? "Steer message"
                            : "Queue message"
                          : threadId === null
                            ? "Start the session"
                            : "Send message"
                      }
                      aria-busy={sending || undefined}
                      disabled={!canSend}
                      onClick={() => void submit(working ? buttonFollowUp : "send")}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground outline-none transition-colors hover:bg-primary-hover focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30"
                    >
                      {sending ? (
                        <Spinner className="size-[15px]" />
                      ) : working ? (
                        buttonFollowUp === "steer" ? (
                          <CornerDownRight className="size-[17px]" aria-hidden="true" />
                        ) : (
                          <Clock className="size-[17px]" aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUp className="size-[19px]" aria-hidden="true" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {!working
                      ? "Send · Enter"
                      : !canSteer
                        ? `Enter queues · ${steeringReason ?? "Steering unavailable for this harness"}`
                        : isSlash
                          ? "Slash commands always queue · Enter"
                          : primaryFollowUp === "steer"
                            ? `Enter steers · ${modLabel}Enter queues`
                            : `Enter queues · ${modLabel}Enter steers`}
                  </TooltipContent>
                </Tooltip>
              )}
              </div>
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

          <div className="mt-2 flex flex-wrap items-center gap-1.5 px-1">
            <DeviceChip
              environments={orderedEnvironments}
              value={targetHostId}
              locked={threadId !== null}
              onPick={pickDevice}
            />

            {threadId === null ? (
              <ProjectChip
                projects={projects}
                value={newSession.projectId}
                hostId={targetHostId}
                onPick={(projectId) => pick({ projectId, worktree: false, worktreeName: null })}
              />
            ) : null}

            <GitChip
              cwd={cwd}
              hostId={targetHostId}
              threadId={threadId}
              worktree={summary?.worktree ?? null}
              choice={
                newSession.worktreeName === null
                  ? null
                  : { name: newSession.worktreeName, isNew: newSession.worktree, base: newSession.worktreeBase }
              }
              onChoose={
                threadId === null
                  ? (choice) =>
                      pick(
                        choice === null
                          ? { worktree: false, worktreeName: null }
                          : { worktree: choice.isNew, worktreeName: choice.name, worktreeBase: choice.base },
                      )
                  : undefined
              }
            />
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
