import { isImeKey } from "@/lib/ime";
import { messageOf } from "@/lib/errors";
import { dismissPendingQuestions, interruptThread, notifyFailure, restoreOutboxRowDoc, scrollTimelineToEnd, showPending, useStopping } from "@/chat/actions";
import { GUTTER } from "@/chat/column";
import { asksSecret } from "@/chat/dock/question.logic";
import { plural } from "@/chat/markdown/markdown.logic";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { Editor, JSONContent } from "@tiptap/react";
import { ArrowLeftRight, ArrowUp, Bot, CircleHelp, Clock, CornerDownRight, GitBranch, Paperclip, ShieldAlert, Square, WifiOff } from "lucide-react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { ModelPicker, modelCatalog, modelPickerDisabled, type ModelChoice } from "@/components/ModelPicker";
import { agentRoom, shownUsageWindows, roomLabel } from "@/context/usage.logic";
import { config as intelligenceConfig } from "@/intelligence/config";
import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { attachmentsIn, ownsPreview, rememberSentImages } from "@/composer/sentImages";
import { TOUCH_QUERY, useMediaQuery, useNarrow } from "@/hooks/useMediaQuery";
import { useNow } from "@/hooks/useNow";
import { useModifierHeld } from "@/hooks/useModifierHeld";
import { cn } from "@/lib/utils";
import type { CodeSymbol } from "@/protocol/CodeSymbol";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api, callForSession } from "@/runtime/api";
import { preSendAfter, usePendingSends } from "@/runtime/pendingSends";
import {
  clearOfflineFiles,
  enqueueCreate,
  enqueueSend,
  readOfflineEntries,
  readOfflineFiles,
  sendNow,
  stageOfflineEntries,
  type OutboxRow,
  type StagedOfflineFile,
} from "@/runtime/sendOutbox";
import { useCheckpoint } from "@/runtime/relay";
import { useSelection } from "@/runtime/selection";
import { whileChanging } from "@/runtime/sessionChanges";
import { hostOffline, patchThreadOptimistic, useAppStore, type EnvironmentState } from "@/runtime/store";
import { resolveNewSessionTarget, useNewSessionTarget } from "@/sessions/newSession";
import { closedWithParent, placeName, wakeTimeLabel } from "@/sessions/sessionList.logic";
import { HarnessActionButton, HarnessTerminal } from "@/settings/harness/HarnessAction";
import { refreshHarnesses } from "@/settings/harness/harnessApi";
import { followUpSetting, readSetting, settingChoice } from "@/settings/settings.logic";
import { writeSetting } from "@/settings/writer";
import { runCommand } from "@/shell/commands/registry";
import { Button } from "@/ui/button";
import { Reveal } from "@/ui/reveal";
import { Spinner } from "@/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";

import { ComposerMenu } from "./ComposerMenu";
import { CacheExpiredNotice, ComposerNotice, ComposerNotices, SessionStatusNotice } from "./ComposerNotice";
import { filesFromTransfer, isImageFile, uploadFiles } from "./attachments.logic";
import { BOX_BUTTON } from "./boxButton";
import { DeviceChip } from "./chips/DeviceChip";
import { GitChip } from "./chips/GitChip";
import { HexToggle } from "./chips/HexToggle";
import { PermissionChip } from "./chips/PermissionChip";
import { ProjectChip } from "./chips/ProjectChip";
import { newSessionPicker, threadPicker } from "./chips/pickers";
import {
  clampIndex,
  commandsFor,
  isBusy,
  localDrafts,
  mentionRows,
  modifierLabel,
  parseMention,
  readDraft,
  resolveKeyIntent,
  slashRows,
  stepIndex,
  writeDraft,
  type MenuRow,
} from "./composer.logic";
import { availableHarnesses, defaultEffort, initialNewSession, type NewSessionDraft, NO_PROJECT } from "./controls.logic";
import { addToDraft, attachmentNodes, countAttachments, draftContent, nextImageNumber } from "./editor/draft.logic";
import { MessageEditor, type EditorAttachment, type EditorTrigger, type MessageEditorHandle } from "./editor/MessageEditor";
import { registerModelPickerOpener } from "./modelPicker";

const drafts = localDrafts();

/** The stable empty record an open session's composer subscribes to instead of every environment (see below). */
const EMPTY_ENVIRONMENTS: Record<string, EnvironmentState> = {};

/** The stable empty harness list while a picked host is missing, so memoized derivations keep their identity. */
const EMPTY_HARNESSES: HarnessInfo[] = [];

/** Mounted composers that have shown each blob preview URL, so one unmount never revokes a URL another still uses. */
const previewOwners = new Map<string, Set<object>>();

function retainPreview(owner: object, url: string): void {
  let owners = previewOwners.get(url);
  if (owners === undefined) {
    owners = new Set();
    previewOwners.set(url, owners);
  }
  owners.add(owner);
}

function releasePreview(owner: object, url: string): void {
  const owners = previewOwners.get(url);
  if (owners === undefined) return;
  owners.delete(owner);
  if (owners.size === 0) previewOwners.delete(url);
}

function previewInUse(url: string): boolean {
  return (previewOwners.get(url)?.size ?? 0) > 0 || ownsPreview(url);
}

/** Whether a restored draft starts with `/`, skipping blank leading blocks and leading whitespace like `submit`. */
function initialIsSlash(doc: JSONContent | undefined): boolean {
  for (const block of doc?.content ?? []) {
    if (block.type !== "paragraph" && block.type !== "heading") return false;
    for (const node of block.content ?? []) {
      if (node.type !== "text") return false;
      const text = (node.text ?? "").trimStart();
      if (text !== "") return text.startsWith("/");
    }
  }
  return false;
}

const EMPTY_NEW_SESSION: NewSessionDraft = {
  projectId: null,
  harness: null,
  model: null,
  effort: null,
  permission: null,
  worktree: false,
  worktreeName: null,
  worktreeBase: "main",
};

interface OpenMenu extends EditorTrigger {
  /** When each session was last active as the menu opened: the list is ordered by it, so nothing moves under Enter. */
  activity: Record<string, number>;
  /** The arrows have chosen a row of this list. */
  moved: boolean;
  index: number;
}

/** Attachment ids of files staged while the host was offline carry this prefix; they are local, never host ids. */
const OFFLINE_ATTACHMENT_PREFIX = "offline:";
const isOfflineAttachmentId = (id: string): boolean => id.startsWith(OFFLINE_ATTACHMENT_PREFIX);
/** The host refuses bodies over 50 MB; refuse them before staging, as the upload path does. */
const MAX_OFFLINE_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** Send or stop: a round button at the end of the box that says its keys on hover. */
function RoundButton({ tooltip, className, ...props }: ComponentProps<"button"> & { tooltip: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className={cn(BOX_BUTTON, "rounded-full", className)} {...props} />
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export function Composer({
  threadId,
  beside = false,
  onCreated,
}: {
  threadId: string | null;
  /** In a pane beside the main conversation, which keeps the page's focus and the keys that answer a request. */
  beside?: boolean;
  onCreated?: (id: string) => void;
}) {
  const summary = useAppStore((s) => (threadId === null ? undefined : s.threads[threadId]));
  const state = useAppStore((s) => (threadId === null ? null : (s.details[threadId]?.state ?? null)));
  const allProjects = useAppStore((s) => s.projects);
  const allThreads = useAppStore((s) => (threadId === null ? s.threads : null));
  const allHarnesses = useAppStore((s) => s.harnesses);
  const primaryUsage = useAppStore((s) => s.usage);
  // An open session's composer needs only its own host's environment here (the device chip reads the full list
  // itself), so it must not subscribe to the whole record and re-render on every other device's news. A new
  // session still resolves its target from the full record, and only then is the record subscribed.
  const environments = useAppStore((s) => (threadId === null ? s.environments : EMPTY_ENVIRONMENTS));
  const threadHostId = useAppStore((s) => (threadId === null ? null : (s.threadHosts[threadId] ?? s.primaryHostId)));
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const targetProjectId = useNewSessionTarget((s) => s.projectId);
  const targetHostPref = useNewSessionTarget((s) => s.hostId);

  const resolvedTarget =
    threadId === null
      ? resolveNewSessionTarget({
          environments,
          primaryHostId,
          allProjects,
          allThreads: allThreads ?? {},
          preferredHostId: targetHostPref,
          preferredProjectId: targetProjectId,
        })
      : null;
  const orderedEnvironments = resolvedTarget?.orderedEnvironments ?? [];
  const targetHostId = threadId !== null ? threadHostId : (resolvedTarget?.hostId ?? null);
  const targetEnv = useAppStore((s) => (targetHostId !== null ? s.environments[targetHostId] : undefined));
  const usage = targetEnv?.usage ?? primaryUsage;
  // A session on a desktop this client is not connected to is listed as last heard, with nowhere to send to; one on a
  // connected desktop that dropped keeps what is sent until it is back.
  const remoteHostForThread = useAppStore((s) =>
    threadId !== null && threadHostId !== null ? (s.remoteHosts[threadHostId] ?? null) : null,
  );
  const remoteHost = threadId !== null && targetHostId !== null && targetEnv === undefined ? remoteHostForThread : null;
  const remoteHostName = remoteHost?.name ?? null;
  const liveRelayed = remoteHost !== null && remoteHost.liveVia !== undefined;
  const unreachable = threadId !== null && targetEnv === undefined && !liveRelayed;
  // Offline or reconnecting, on a session's host or the one a new session targets: sends wait in the durable outbox.
  const targetOffline = targetHostId !== null && !liveRelayed && (targetEnv === undefined || hostOffline(targetEnv.status));
  const offlineHostName = unreachable
    ? (remoteHostName ?? "Its desktop")
    : targetEnv !== undefined && hostOffline(targetEnv.status)
      ? targetEnv.name
      : null;
  // While a picked host is missing (offline, reconnecting), show no projects or harnesses rather than another
  // host's — substituting would look like the target switched on its own.
  const stickyHostMissing = threadId === null && targetHostPref !== null && targetEnv === undefined;
  const projects = stickyHostMissing ? [] : targetEnv ? targetEnv.projects : allProjects;
  const harnesses = stickyHostMissing ? EMPTY_HARNESSES : targetEnv ? targetEnv.harnesses : allHarnesses;
  const settings = useAppStore((s) => (targetHostId !== null ? s.environments[targetHostId]?.settings : null) ?? s.settings);
  const shownUsage = shownUsageWindows(usage, settings);

  useEffect(() => {
    if (threadId === null && targetHostId !== null) useAppStore.getState().setActiveSessionHost(targetHostId);
  }, [threadId, targetHostId]);

  const [initial] = useState(() => draftContent(readDraft(drafts, threadId)));
  const [empty, setEmpty] = useState(initial === undefined);
  const [isSlash, setIsSlash] = useState(() => initialIsSlash(initial));
  // Blob preview URLs of this box's attachment chips, by attachment id: adopted from the restored draft and
  // from every edit, and revoked once their chip has left the box and the composer unmounts — unless a sent
  // message still shows the URL (`sentImages` owns it), or the send is still in flight. Deferring the revoke past
  // an undo restores the same URL, and lets a chip added during a send keep its preview.
  const [ownedPreviews] = useState(() => new Map<string, string>());
  /** This mounted box's token in the module-level preview owner registry. */
  const previewOwnerRef = useRef<object>({});
  const retainedPreviewsRef = useRef(new Set<string>());
  const sentPreviewsRef = useRef(new Set<string>());
  const doomedPreviewsRef = useRef(new Set<string>());
  const lastAttachmentsRef = useRef<readonly EditorAttachment[] | null>(null);
  const markPreviews = (doc: JSONContent, sent: boolean) => {
    for (const attrs of attachmentsIn(doc)) {
      if (typeof attrs.preview !== "string") continue;
      if (!sent) sentPreviewsRef.current.delete(attrs.preview);
      else if (attrs.preview.startsWith("blob:")) sentPreviewsRef.current.add(attrs.preview);
    }
  };
  useEffect(() => {
    for (const attrs of attachmentsIn(initial)) {
      if (typeof attrs.id === "string" && typeof attrs.preview === "string" && attrs.preview.startsWith("blob:")) {
        ownedPreviews.set(attrs.id, attrs.preview);
        if (!retainedPreviewsRef.current.has(attrs.preview)) {
          retainedPreviewsRef.current.add(attrs.preview);
          retainPreview(previewOwnerRef.current, attrs.preview);
        }
      }
    }
  }, [initial, ownedPreviews]);
  useEffect(
    () => () => {
      for (const url of retainedPreviewsRef.current) releasePreview(previewOwnerRef.current, url);
      retainedPreviewsRef.current.clear();
      for (const url of doomedPreviewsRef.current) {
        if (!sentPreviewsRef.current.has(url) && !previewInUse(url)) URL.revokeObjectURL(url);
      }
      doomedPreviewsRef.current.clear();
    },
    [],
  );
  /** Adopts the previews now in the box and defers revoking each owned URL whose chip is gone to unmount. */
  const reconcilePreviews = (attachments: readonly EditorAttachment[]) => {
    if (lastAttachmentsRef.current === attachments) return;
    lastAttachmentsRef.current = attachments;
    const presentIds = new Set<string>();
    const presentUrls = new Set<string>();
    for (const { id, preview } of attachments) {
      presentIds.add(id);
      if (preview.startsWith("blob:")) {
        presentUrls.add(preview);
        if (!retainedPreviewsRef.current.has(preview)) {
          retainedPreviewsRef.current.add(preview);
          retainPreview(previewOwnerRef.current, preview);
        }
        doomedPreviewsRef.current.delete(preview);
        if (!sentPreviewsRef.current.has(preview) && !ownedPreviews.has(id)) {
          ownedPreviews.set(id, preview);
        }
      }
    }
    for (const [id, url] of ownedPreviews) {
      if (presentIds.has(id)) continue;
      ownedPreviews.delete(id);
      if (url.startsWith("blob:") && !presentUrls.has(url)) doomedPreviewsRef.current.add(url);
    }
  };
  // A restored draft already holds its attachment chips; count them from the first frame, before any edit.
  const [attachmentCount, setAttachmentCount] = useState(() => countAttachments(initial));
  /** Files attached while the target host was offline, staged in IndexedDB under the draft key until a send, keyed by their chip ids. Async submit paths read this ref, so it is the source of truth. */
  const offlineEntriesRef = useRef<StagedOfflineFile[]>([]);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Where Escape closed a menu, so typing on in the same token does not bring it back.
  const dismissedAt = useRef<number | null>(null);
  const [found, setFound] = useState<{ root: string; query: string; paths: string[]; symbols: CodeSymbol[] }>({
    root: "",
    query: "",
    paths: [],
    symbols: [],
  });
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);
  const picked = useNewSessionTarget((s) => s.picked);
  const auto = intelligenceConfig(settings);
  type Nudge = { kind: string; text: string; harness: string; model: string | null };
  const [nudge, setNudge] = useState<(Nudge & { key: string }) | null>(null);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [terminalAction, setTerminalAction] = useState<HarnessTerminalAction | null>(null);
  const narrow = useNarrow();
  // Enter writes a newline on any touch-first device, not only on narrow windows: a phone held sideways or a tablet
  // is wide but still types with a thumb.
  const touch = useMediaQuery(TOUCH_QUERY);

  // Keep the new session on the host that owns its uploaded attachments, as switching devices would leave invalid IDs.
  const hasDraftAttachments = threadId === null && (attachmentCount > 0 || uploading > 0);
  useEffect(() => {
    if (threadId !== null) return;
    useNewSessionTarget.getState().setAttachmentsHost(hasDraftAttachments ? targetHostId : null);
  }, [hasDraftAttachments, targetHostId, threadId]);

  const editorRef = useRef<MessageEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendingRef = useRef(false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftDirtyRef = useRef(false);
  const draftKey = threadId ?? NEW_SESSION_DRAFT;
  // Handlers that outlive a render (a refused row arriving after the user switched sessions) read the current key here.
  const dropping = useComposerDraft((s) => s.dropTarget === draftKey);
  const draftKeyRef = useRef(draftKey);
  useEffect(() => {
    draftKeyRef.current = draftKey;
  }, [draftKey]);

  // Files staged while the host was offline survive a reload in IndexedDB; their chips come back with the draft.
  useEffect(() => {
    let active = true;
    // A different draft keys different files; drop the previous draft's before this one loads.
    offlineEntriesRef.current = [];
    void readOfflineEntries(draftKey)
      .then((entries) => {
        if (active && entries.length > 0) offlineEntriesRef.current = entries;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [draftKey]);

  const cancelDraftTimer = () => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
  };

  const persistDraft = useCallback(
    (box: MessageEditorHandle | null) => {
      if (!draftDirtyRef.current || box === null) return;
      draftDirtyRef.current = false;
      writeDraft(drafts, threadId, box.isEmpty() ? "" : JSON.stringify(box.json()));
    },
    [threadId],
  );

  const flushDraft = () => {
    cancelDraftTimer();
    persistDraft(editorRef.current);
  };

  useEffect(() => {
    const box = editorRef.current;
    return () => {
      cancelDraftTimer();
      persistDraft(box);
    };
  }, [persistDraft]);

  const scheduleDraftSave = (isEmpty: boolean) => {
    cancelDraftTimer();
    if (isEmpty) {
      draftDirtyRef.current = false;
      writeDraft(drafts, threadId, "");
      return;
    }
    draftDirtyRef.current = true;
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      persistDraft(editorRef.current);
    }, 250);
  };

  // Its agent takes seconds to load, which is about as long as the message takes to write. One request per opening: the
  // host lets go of an agent nothing is sent to, and the send starts it as before.
  const startedAhead = useRef(false);
  const startAhead = () => {
    if (startedAhead.current || threadId === null || staged !== null) return;
    if (summary?.status !== "stopped" || targetEnv?.status !== "open") return;
    startedAhead.current = true;
    // A host from before this has no such method.
    void api.warmThread(threadId).catch(() => undefined);
  };

  const working = isBusy(summary?.status);
  const checkpoint = useCheckpoint(threadId);
  const stopping = useStopping(threadId);
  const sentPending = usePendingSends(
    (s) => threadId !== null && (s.byThread[threadId] ?? []).some((entry) => !entry.durable),
  );
  const followUp = followUpSetting(settings);

  const fallback: NewSessionDraft =
    threadId === null
      ? initialNewSession({
          projects,
          threads: targetEnv ? Object.values(targetEnv.threads) : Object.values(allThreads ?? {}),
          harnesses,
          preferredProjectId: targetProjectId,
          harness: readSetting(settings, "harness"),
          model: readSetting(settings, "new_session.model"),
          permission: readSetting(settings, "new_session.permission_mode"),
        })
      : EMPTY_NEW_SESSION;
  // A project the user picked stays the target even while the host's project list is stale (reconnecting); only a
  // null preference falls back to the derived default. The project lookup below yields null while it is unavailable.
  const knownTarget = threadId === null ? targetProjectId : null;
  // Validate picked harness/model only against fresh data: while the target host is reconnecting (stale welcome)
  // or temporarily missing, its harness list may be empty or outdated, and resetting here would silently drop the
  // choice. With no host preference and no host at all, the merged list is all there is.
  const harnessDataFresh =
    threadId !== null ||
    (targetEnv?.welcome != null && targetEnv.status === "open") ||
    (targetEnv === undefined && targetHostPref === null);
  const harnessStands = !harnessDataFresh || availableHarnesses(harnesses).some((info) => info.harness === picked.harness);
  const pickedHarness = (harnessStands ? picked.harness : null) ?? fallback.harness;
  // The model must also still be in the effective harness's catalog; a refreshed catalog can drop a model while
  // keeping its harness, and submitting a removed model would fail at session creation.
  const effectiveHarnessInfo = harnesses.find((info) => info.harness === pickedHarness);
  const modelGone =
    harnessDataFresh && picked.model != null && !effectiveHarnessInfo?.models.some((m) => m.id === picked.model);
  // An explicit pick wins, including "Agent default" (null); only an unpicked draft takes the derived default.
  const effectiveModel = modelGone
    ? (effectiveHarnessInfo?.models[0]?.id ?? fallback.model)
    : picked.model !== undefined
      ? picked.model
      : fallback.model;
  const newSession: NewSessionDraft = {
    projectId: knownTarget ?? fallback.projectId,
    harness: pickedHarness,
    model: effectiveModel,
    effort:
      threadId !== null
        ? null
        : defaultEffort(
            effectiveHarnessInfo,
            picked.effort ?? fallback.effort ?? readSetting(settings, "new_session.effort"),
            effectiveModel,
          ),
    permission: picked.permission ?? fallback.permission,
    worktree: picked.worktree ?? false,
    worktreeName: picked.worktreeName ?? null,
    worktreeBase: picked.worktreeBase ?? "main",
  };

  const nudgeKey = threadId ?? "new";
  useEffect(() => {
    if (!auto.suggestions) return;
    let active = true;
    const params = threadId ? { id: threadId } : { harness: newSession.harness };
    void callForSession<Nudge | null>("intelligence.nudge", params, targetHostId)
      .then((n) => { if (active) setNudge(n ? { ...n, key: nudgeKey + ":" + n.kind } : null); }).catch(() => undefined);
    return () => { active = false; };
  }, [auto.suggestions, threadId, targetHostId, nudgeKey, summary?.status, summary?.harness, state?.cacheExpired, newSession.harness, primaryUsage]);

  const rawStaged = useComposerDraft((s) => (threadId === null ? null : (s.handoff[threadId] ?? null)));
  // With a message for another agent waiting, the session will have left this one by the time the next is read.
  const leaving = state?.queued.some((message) => message.handoff !== undefined) === true;
  const staged = rawStaged !== null && summary !== undefined && (leaving || rawStaged.harness !== summary.harness) ? rawStaged : null;
  const effectiveHarness = threadId === null ? newSession.harness : (staged?.harness ?? summary?.harness ?? null);
  const activeHarnessInfo = harnesses.find((info) => info.harness === effectiveHarness);
  // A signed-out agent takes no message until it is signed in again; the composer says so and offers the way back.
  /** Whether the host can hold this session's writes to its project. */
  const canHold = activeHarnessInfo?.projectOnly === true;
  const signedOut = activeHarnessInfo?.signedOut === true;
  const canSteer = staged !== null || (activeHarnessInfo?.steering ?? "followUp") !== "queueOnly";
  const steeringReason = staged !== null ? null : (activeHarnessInfo?.steeringReason ?? null);
  const primaryFollowUp: "queue" | "steer" = !canSteer || isSlash ? "queue" : followUp;
  const modHeld = useModifierHeld();
  const otherFollowUp = primaryFollowUp === "steer" ? "queue" : "steer";
  const buttonFollowUp = modHeld && canSteer && !isSlash ? otherFollowUp : primaryFollowUp;

  const commands = commandsFor(staged !== null ? undefined : state?.commands, harnesses, effectiveHarness);
  const project = threadId === null ? (projects.find((p) => p.id === newSession.projectId) ?? null) : null;
  const cwd = summary?.cwd ?? project?.path ?? null;
  // The draft has no project when the user says so, and when there is none to default to.
  const projectless =
    threadId === null ? newSession.projectId === null || newSession.projectId === NO_PROJECT : summary?.projectId === null;

  const mentionRoot = `${targetHostId ?? ""}\u0000${cwd ?? ""}`;
  const mentionQuery = menu?.kind === "mention" ? menu.query : null;
  /** The computer a session is on, when that is not the one this message goes to. Read fresh from the store, as it is only consulted when a menu opens or a handoff lands. */
  const deviceOf = (id: string) => {
    const store = useAppStore.getState();
    const owner = store.threadHosts[id] ?? targetHostId;
    return owner === null || owner === targetHostId ? null : (store.environments[owner]?.name ?? store.remoteHosts[owner]?.name ?? null);
  };
  // Project names by id, built once per project list instead of a linear scan per session in the mention menu.
  const projectNameById = useMemo(() => new Map(allProjects.map((project) => [project.id, project.name])), [allProjects]);
  const sessions =
    menu?.kind === "mention"
      ? Object.values(useAppStore.getState().threads)
          .filter((t) => t.id !== threadId && !t.side)
          .map((t) => ({
            id: t.id,
            title: t.title,
            // A desktop this client is not connected to passes on its sessions without its projects.
            project: placeName(t, t.projectId === null ? undefined : projectNameById.get(t.projectId)),
            device: deviceOf(t.id),
            // One that appeared since the menu opened goes last.
            lastActivity: menu.activity[t.id] ?? 0,
            subagent: t.parentId !== null,
          }))
      : [];
  const rows: MenuRow[] =
    menu === null
      ? []
      : menu.kind === "slash"
        ? slashRows(commands, menu.query)
        : mentionRows({
            query: menu.query,
            // The last answer stays up, narrowed to what is typed now, until the next one lands.
            paths: found.root === mentionRoot ? found.paths : [],
            symbols: found.root === mentionRoot ? found.symbols : [],
            sessions,
          });
  const highlighted = clampIndex(menu?.index ?? 0, rows.length);
  const searching = mentionQuery !== null && cwd !== null && (found.root !== mentionRoot || found.query !== mentionQuery);
  // After a space the writer may just be done with the sentence, so Enter sends unless the arrows chose a row.
  const enterSends = menu?.kind === "mention" && /\s$/.test(menu.query) && !menu.moved;
  // With a space in it and nothing matching, an `@` is just part of the sentence: Enter sends and Escape stops.
  const openMenu = menu !== null && !(menu.kind === "mention" && /\s/.test(menu.query) && rows.length === 0) ? menu : null;
  const asked = state?.pending[0];
  // What is typed in this box goes to the agent, so a password or key must not be.
  const secretAsked = state?.pending.some(asksSecret) === true;
  const canStart = threadId !== null || newSession.harness !== null;
  const stoppable = threadId !== null && (working || sentPending);
  const nothingToSend = empty && attachmentCount === 0 && uploading === 0;
  const canSend =
    (!empty || attachmentCount > 0) && uploading === 0 && (threadId !== null || !sending) && canStart && !unreachable
    && !signedOut;
  const modLabel = modifierLabel(navigator.userAgent);

  useEffect(() => {
    if (mentionQuery === null || cwd === null) return;
    let cancelled = false;
    const parsed = parseMention(mentionQuery);
    const host = targetHostId ? ([targetHostId] as const) : [];
    const timer = setTimeout(() => {
      const show = (paths: string[], symbols: CodeSymbol[]) => !cancelled && setFound({ root: mentionRoot, query: mentionQuery, paths, symbols });
      const none = () => show([], []);
      if (parsed.kind === "path") api.searchFiles(cwd, parsed.path, 20, ...host).then((paths) => show(paths, []), none);
      else if (parsed.name === "" || /\s/.test(mentionQuery)) none();
      else api.searchSymbols(cwd, parsed.name, 20, ...host).then((symbols) => show([], symbols), none);
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, mentionRoot, cwd, targetHostId]);

  const accept = (row: MenuRow) => {
    if (menu === null) return;
    editorRef.current?.pick(menu, row.insert);
    setMenu(null);
  };

  // Read when something lands, which is long after the render that knew the devices.
  const deviceOfRef = useRef(deviceOf);
  useLayoutEffect(() => {
    deviceOfRef.current = deviceOf;
  });
  const drainPending = useCallback(() => {
    const box = editorRef.current;
    if (box === null || (useComposerDraft.getState().pending[draftKey]?.length ?? 0) === 0) return;
    box.receive(useComposerDraft.getState().take(draftKey), (id) => {
      const session = useAppStore.getState().threads[id];
      return session === undefined ? null : { kind: "session", id, title: session.title, device: deviceOfRef.current(id) };
    });
  }, [draftKey]);
  useEffect(() => {
    drainPending();
    return useComposerDraft.subscribe(drainPending);
  }, [drainPending]);

  /** Files attached while the host is offline wait in IndexedDB and upload when the message finally sends. */
  const stageFilesOffline = (files: File[]) => {
    const accepted = files.filter((file) => {
      if (file.size <= MAX_OFFLINE_ATTACHMENT_BYTES) return true;
      toast.error(`Could not attach ${file.name}`, { description: "Files must be under 50 MB." });
      return false;
    });
    if (accepted.length === 0) return;
    // Each file is staged under the id its chip carries, so a chip removed later never attaches its file.
    const staged = accepted.map((file) => ({ id: `${OFFLINE_ATTACHMENT_PREFIX}${crypto.randomUUID()}`, file }));
    const next = [...offlineEntriesRef.current, ...staged];
    offlineEntriesRef.current = next;
    void stageOfflineEntries(draftKey, next).catch((error: unknown) =>
      notifyFailure("Could not save the files to send later", error),
    );
    const chips = staged.map(({ id, file }) => ({
      attachment: {
        id,
        name: file.name,
        mime: file.type,
        bytes: file.size,
      },
      preview: isImageFile(file) ? URL.createObjectURL(file) : "",
    }));
    const box = editorRef.current;
    if (box !== null) box.attach(chips);
    else useComposerDraft.getState().insert(draftKey, { kind: "files", files: chips });
  };

  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    if (threadId === null) useNewSessionTarget.getState().setAttachmentsHost(targetHostId);
    if (targetOffline) {
      stageFilesOffline(files);
      return;
    }
    const startedOn = threadId;
    setUploading((n) => n + files.length);
    uploadFiles(files, (file) => api.uploadAttachment(file, targetHostId))
      .then((result) => {
        const box = editorRef.current;
        if (box === null && useSelection.getState().threadId === startedOn) {
          // Left and come back to: another box shows this draft now, and would save over a change made under it.
          useComposerDraft.getState().insert(startedOn ?? NEW_SESSION_DRAFT, {
            kind: "files",
            files: result.uploaded.map(({ attachment, file }) => ({ attachment, preview: isImageFile(file) ? URL.createObjectURL(file) : "" })),
          });
        } else if (box === null) {
          const chips = attachmentNodes(
            result.uploaded.map(({ attachment }) => ({ attachment, preview: "" })),
            nextImageNumber(draftContent(readDraft(drafts, startedOn))),
          );
          if (chips.length > 0) writeDraft(drafts, startedOn, addToDraft(readDraft(drafts, startedOn), [{ type: "paragraph", content: chips }], false));
        } else {
          box.attach(
            result.uploaded.map(({ attachment, file }) => ({
              attachment,
              preview: isImageFile(file) ? URL.createObjectURL(file) : "",
            })),
          );
        }
        if (result.failed.length > 0) {
          toast.error(
            result.failed.length === 1 ? `Could not attach ${result.failed[0]}` : `Could not attach ${result.failed.length} files`,
            { description: "Files must be under 50 MB and the host must be reachable." },
          );
        }
      })
      .catch((error: unknown) => notifyFailure("Could not attach the files", error))
      .finally(() => setUploading((n) => Math.max(0, n - files.length)));
  };

  const cleared = () => {
    cancelDraftTimer();
    draftDirtyRef.current = false;
    editorRef.current?.clear();
    writeDraft(drafts, threadId, "");
    setEmpty(true);
    setIsSlash(false);
    setAttachmentCount(0);
    setMenu(null);
  };

  /** Puts a message the host refused back where its writer is: this box, the one that replaced it, or the saved draft. */
  const giveBack = (doc: JSONContent) => {
    // The send was refused, so no sent message shows these previews: they are this box's to revoke again when
    // their chips next leave it.
    markPreviews(doc, false);
    const back = editorRef.current;
    if (back !== null) back.restore(doc);
    else if (useSelection.getState().threadId === threadId) useComposerDraft.getState().insert(draftKey, { kind: "message", doc });
    else writeDraft(drafts, threadId, addToDraft(readDraft(drafts, threadId), doc.content ?? [], true));
  };

  /** Forgets the staged files a sent row carried, keeping any staged since, in the ref and in IndexedDB. */
  const clearStagedEntries = (sent: StagedOfflineFile[]) => {
    if (sent.length === 0) return;
    const ids = new Set(sent.map((entry) => entry.id));
    const remaining = offlineEntriesRef.current.filter((entry) => !ids.has(entry.id));
    offlineEntriesRef.current = remaining;
    void (remaining.length > 0 ? stageOfflineEntries(draftKey, remaining) : clearOfflineFiles(draftKey)).catch(() => undefined);
  };

  /**
   * Stages a refused row's offline files again under the chip ids its document carries, so resubmitting still uploads
   * them. Files staged since the send are kept, and the box's own ref is restored when the row belongs to the draft on
   * screen.
   */
  const restageRefusedFiles = (refused: OutboxRow) => {
    if (refused.files.length === 0) return;
    const key = refused.method === "threads.create" ? NEW_SESSION_DRAFT : refused.threadId;
    if (key === null) return;
    const doc = refused.doc as JSONContent | null;
    const ids =
      doc !== null && typeof doc === "object"
        ? attachmentsIn(doc)
            .map((attrs) => attrs.id)
            .filter((id): id is string => typeof id === "string" && isOfflineAttachmentId(id))
        : [];
    const restaged = refused.files.map((file, at) => ({
      id: ids[at] ?? `${OFFLINE_ATTACHMENT_PREFIX}${crypto.randomUUID()}`,
      file,
    }));
    void (async () => {
      const existing = await readOfflineEntries(key).catch(() => []);
      const restagedIds = new Set(restaged.map((entry) => entry.id));
      const merged = [...restaged, ...existing.filter((entry) => !restagedIds.has(entry.id))];
      await stageOfflineEntries(key, merged);
      if (key === draftKeyRef.current) offlineEntriesRef.current = merged;
    })().catch(() => undefined);
  };

  /** Where the host's entry for an accepted row lands: captured before the RPC goes out so an early entry event cannot push `after` past itself. */
  const settledAfter = (row: OutboxRow): number | undefined => {
    const detail = row.threadId === null ? undefined : useAppStore.getState().details[row.threadId];
    return preSendAfter(row, detail?.entries, detail?.entryTimestamps);
  };

  /**
   * The staged files for the offline chips in a document, in the chips' order. Reads IndexedDB directly when the
   * box's own load has not finished, so an Enter that beats the load still sends its files; rows staged before chip
   * ids were kept fall back to their plain file list, positionally.
   */
  const stagedEntriesFor = async (offlineIds: string[]): Promise<StagedOfflineFile[]> => {
    if (offlineIds.length === 0) return [];
    let entries = offlineEntriesRef.current;
    if (entries.length === 0) {
      entries = await readOfflineEntries(draftKey).catch(() => []);
      if (entries.length > 0) offlineEntriesRef.current = entries;
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry.file]));
    const legacy = entries.length === 0 ? await readOfflineFiles(draftKey).catch(() => []) : [];
    return offlineIds.flatMap((id, at) => {
      const file = byId.get(id) ?? legacy[at];
      return file === undefined ? [] : [{ id, file }];
    });
  };

  const createSession = async (prompt: string, attachmentIds: string[], doc: JSONContent, offlineIds: string[]) => {
    if (!project && !projectless) {
      markPreviews(doc, false);
      return void toast.error("Pick a project first", { description: "That one is not available right now." });
    }
    if (!newSession.harness) {
      markPreviews(doc, false);
      return void toast.error("No agent can run", { description: "Enable one in Settings, or sign it in." });
    }
    if (!prompt) {
      markPreviews(doc, false);
      return void toast.error("Write the first message", { description: "A session starts from what you ask it." });
    }
    const harness = newSession.harness;
    const agentName = harnesses.find((info) => info.harness === harness)?.name ?? harness;
    const payload = {
      cwd: project?.path ?? null,
      harness,
      model: newSession.model,
      effort: newSession.effort,
      permission: newSession.permission,
      ...(canHold && { projectOnly: readSetting(settings, "new_session.project_only") === true }),
      prompt,
      attachments: attachmentIds,
      parentId: null,
      side: false,
      worktree: newSession.worktree && newSession.worktreeName === null,
      ...(newSession.worktreeName !== null && {
        worktreeName: newSession.worktreeName,
        worktreeBase: newSession.worktreeBase,
      }),
    };
    // With no host to queue to, send as before: the starting view shows while the host answers.
    if (targetHostId === null) {
      // Emptied now, as for any message: what is written while the session is made belongs to the next one.
      cleared();
      const startKey = usePendingSends.getState().begin({ text: prompt, after: 0, harness, name: agentName });
      try {
        const created = await api.createThread(payload, targetHostId);
        rememberSentImages(created.id, doc);
        useNewSessionTarget.getState().clearPicked();
        // Whoever opened another session, or started another new one, meanwhile stays where they went.
        const ownsHome = usePendingSends.getState().starting?.key === startKey;
        usePendingSends.getState().land(startKey, created.id);
        if (ownsHome && useSelection.getState().threadId === null) useSelection.getState().select(created.id);
        onCreated?.(created.id);
      } catch (error) {
        usePendingSends.getState().abandon(startKey);
        giveBack(doc);
        notifyFailure("Could not start the session", error);
      }
      return;
    }
    // Durable path: the create is persisted before the draft clears, so a failed write never loses the first message.
    // Only the offline chips present keep their files, in document order: a chip removed while offline never attaches
    // its file or shifts the positional image refs. Read after the caller's send guard is set, so a second Enter in
    // the same tick cannot enqueue the same words twice.
    const stagedEntries = await stagedEntriesFor(offlineIds);
    const provisionalKey = `new:${crypto.randomUUID()}`;
    let row: OutboxRow;
    try {
      row = await enqueueCreate({
        hostId: targetHostId,
        provisionalKey,
        harness,
        agentName,
        params: payload,
        doc,
        files: stagedEntries.map((entry) => entry.file),
      });
    } catch (error) {
      markPreviews(doc, false);
      notifyFailure("Could not save the session to start when the device reconnects", error);
      return;
    }
    cleared();
    clearStagedEntries(stagedEntries);
    // The persisted row draws the starting view and its first-message bubble, under the key the row carries.
    usePendingSends.getState().hydrate([row]);
    await sendNow(row, {
      beforeSend: settledAfter,
      onSent: (sentRow, result, after) => {
        const created = result as ThreadSummary;
        usePendingSends.getState().markDispatched(sentRow.commandId, after ?? settledAfter(sentRow));
        if (sentRow.doc !== null && typeof sentRow.doc === "object") rememberSentImages(created.id, sentRow.doc as JSONContent);
        // The answer is the session as it was made. Over a slow link the news that it is working can get here first.
        if (useAppStore.getState().threads[created.id] === undefined) {
          useAppStore.getState().applyEnvironmentEvent(sentRow.hostId, { type: "thread", seq: 0, thread: created });
        }
        // A drain can send an older row first; each row lands under its own key.
        const key = sentRow.provisionalKey;
        if (key === null) return;
        // Only this composer's own row clears the picks made here; another row's create leaves them alone.
        if (key === provisionalKey) useNewSessionTarget.getState().clearPicked();
        // Whoever opened another session, or started another new one, meanwhile stays where they went.
        const ownsHome = usePendingSends.getState().starting?.key === key;
        usePendingSends.getState().land(key, created.id);
        if (ownsHome && useSelection.getState().threadId === null) useSelection.getState().select(created.id);
        if (key === provisionalKey) onCreated?.(created.id);
      },
      onRefused: (refused, error) => {
        usePendingSends.getState().removeByCommandId(refused.commandId);
        restageRefusedFiles(refused);
        if (refused.commandId === row.commandId) {
          // This composer's own row: its document comes back into this box.
          if (refused.doc !== null && typeof refused.doc === "object") giveBack(refused.doc as JSONContent);
          notifyFailure("Could not start the session", error);
          return;
        }
        // A drain sent another thread's row: its document goes back to its own draft, not this box.
        restoreOutboxRowDoc(refused);
        notifyFailure(
          refused.method === "threads.create" ? "Could not start the session" : "Could not send the message",
          error,
        );
      },
      onDeferred: (deferred, error) => {
        usePendingSends.getState().markError(deferred.commandId, messageOf(error));
      },
    });
  };

  const submit = async (intent: "send" | "queue" | "steer") => {
    const box = editorRef.current;
    if (box === null || uploading > 0 || !canStart) return;
    if (threadId === null && sendingRef.current) return;
    const text = box.markdown();
    const sent = box.json();
    const allIds = box.attachmentIds();
    // Files staged offline carry local ids; the outbox uploads them at send time and merges the real ids in.
    const ids = allIds.filter((id) => !isOfflineAttachmentId(id));
    // The offline chips actually in the document, in document order.
    const offlineIds = attachmentsIn(sent)
      .map((attrs) => attrs.id)
      .filter((id): id is string => typeof id === "string" && isOfflineAttachmentId(id));
    if (text.trim() === "" && allIds.length === 0) return;
    // A signed-out agent takes no message, however it would be sent; the draft stays in the box.
    if (signedOut) return;
    // The captured document's previews belong to the send from here on, before any await lets an edit or unmount
    // touch them; refused sends unmark them in `giveBack`.
    markPreviews(sent, true);
    if (threadId === null) {
      sendingRef.current = true;
      setSending(true);
      try {
        await createSession(text, ids, sent, offlineIds);
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }
    // A message sent in place of a waiting question dismisses it; a refused send puts both back.
    const takeBackQuestions = dismissPendingQuestions(threadId);
    const handoff = staged;
    const rollbackHandoff = handoff !== null && (!working || intent === "steer") ? patchThreadOptimistic(threadId, handoff) : null;
    if (handoff !== null) useComposerDraft.getState().setHandoff(threadId, null);
    const params = {
      threadId,
      text,
      attachments: ids,
      steer: intent === "steer",
      ...(handoff !== null && { handoff }),
    };
    // With no host to queue to, or a bare /compact (which shows as a compaction, never a message bubble), send as before.
    if (targetHostId === null || text.trim() === "/compact") {
      rememberSentImages(threadId, sent);
      cleared();
      requestAnimationFrame(() => editorRef.current?.focus());
      const takeBack =
        intent !== "queue" && text.trim() !== "/compact"
          ? showPending(threadId, text, intent === "steer" ? { kind: "steer" } : undefined)
          : null;
      try {
        await api.sendMessage(params);
      } catch (error) {
        rollbackHandoff?.();
        takeBackQuestions();
        if (handoff !== null) useComposerDraft.getState().setHandoff(threadId, handoff);
        takeBack?.();
        giveBack(sent);
        notifyFailure(intent === "steer" ? "Could not steer the turn" : "Could not send the message", error);
      }
      return;
    }
    // Durable path: the outbox row is persisted before the draft clears, so a failed write never loses the message.
    // The guard covers only the persist-and-clear stretch, so a second Enter cannot enqueue the same words twice.
    if (sendingRef.current) {
      takeBackQuestions();
      return;
    }
    sendingRef.current = true;
    // Only the offline chips present keep their files, in document order: a chip removed while offline never attaches
    // its file or shifts the positional image refs.
    const stagedEntries = await stagedEntriesFor(offlineIds);
    let row: OutboxRow;
    try {
      row = await enqueueSend({ hostId: targetHostId, threadId, params, doc: sent, files: stagedEntries.map((entry) => entry.file) });
    } catch (error) {
      sendingRef.current = false;
      markPreviews(sent, false);
      rollbackHandoff?.();
      takeBackQuestions();
      if (handoff !== null) useComposerDraft.getState().setHandoff(threadId, handoff);
      notifyFailure("Could not save the message to send when the device reconnects", error);
      return;
    }
    rememberSentImages(threadId, sent);
    cleared();
    sendingRef.current = false;
    clearStagedEntries(stagedEntries);
    requestAnimationFrame(() => editorRef.current?.focus());
    showPending(threadId, text, intent === "steer" ? { kind: "steer" } : undefined, {
      commandId: row.commandId,
      hostId: row.hostId,
      durable: true,
    });
    await sendNow(row, {
      beforeSend: settledAfter,
      onSent: (sentRow, _result, after) => {
        usePendingSends.getState().markDispatched(sentRow.commandId, after ?? settledAfter(sentRow));
      },
      onRefused: (refused, error) => {
        usePendingSends.getState().removeByCommandId(refused.commandId);
        restageRefusedFiles(refused);
        if (refused.commandId === row.commandId) {
          // This composer's own row: the handoff it carried and its document come back here.
          rollbackHandoff?.();
          takeBackQuestions();
          if (handoff !== null) useComposerDraft.getState().setHandoff(threadId, handoff);
          if (refused.doc !== null && typeof refused.doc === "object") giveBack(refused.doc as JSONContent);
          notifyFailure(intent === "steer" ? "Could not steer the turn" : "Could not send the message", error);
          return;
        }
        // A drain sent another thread's row: its document goes back to its own draft, not this box.
        restoreOutboxRowDoc(refused);
        notifyFailure(
          refused.method === "threads.create" ? "Could not start the session" : "Could not send the message",
          error,
        );
      },
      onDeferred: (deferred, error) => {
        usePendingSends.getState().markError(deferred.commandId, messageOf(error));
      },
    });
  };

  const onKeyDown = (event: KeyboardEvent, editor: Editor): boolean => {
    const composing = isImeKey(event);
    if (event.key === "Escape" && !event.repeat && !composing && openMenu === null && stoppable) {
      event.preventDefault();
      void interruptThread(threadId);
      return true;
    }
    const keyPress = {
      key: event.key,
      shiftKey: event.shiftKey,
      modKey: event.metaKey || event.ctrlKey,
      working,
      followUp,
      isSlash,
      canSteer,
      composing,
      menu: openMenu !== null,
      enterNewline: touch,
    };
    let intent = resolveKeyIntent(keyPress);
    if (intent === "menu" && (rows.length === 0 ? event.key !== "Escape" : event.key === "Enter" && enterSends)) intent = resolveKeyIntent({ ...keyPress, menu: false });
    if (intent === "none") return false;
    if (intent === "newline") {
      event.preventDefault();
      editor.commands.first(({ commands: c }) => [
        () => c.newlineInCode(),
        () => c.splitListItem("listItem"),
        () => c.createParagraphNear(),
        () => c.liftEmptyBlock(),
        () => c.splitBlock(),
      ]);
      return true;
    }
    if (intent !== "menu" && editor.isActive("codeBlock") && !keyPress.modKey) return false;
    event.preventDefault();
    if (intent === "menu") {
      if (event.key === "Escape") {
        dismissedAt.current = menu?.from ?? null;
        setMenu(null);
      }
      else if (event.key === "Enter" || event.key === "Tab") {
        const row = rows[highlighted];
        if (row) accept(row);
      } else if (menu) {
        setMenu({ ...menu, moved: true, index: stepIndex(highlighted, event.key === "ArrowDown" ? 1 : -1, rows.length) });
      }
      return true;
    }
    void submit(intent === "send" && working ? primaryFollowUp : intent);
    return true;
  };

  const pick = (patch: Partial<NewSessionDraft>) => {
    useNewSessionTarget.getState().pick(patch, targetHostId);
  };
  const moveToProject = (projectId: string) => {
    if (threadId === null || projectId === summary?.projectId) return;
    const name = projects.find((p) => p.id === projectId)?.name;
    whileChanging(threadId, "project", () => api.setThreadProject(threadId, projectId)).then(
      () => toast.success(name === undefined ? "Moved to the project" : `Moved to ${name}`),
      (error: unknown) => notifyFailure("Could not move the session", error),
    );
  };
  const pickDevice = (nextHostId: string) => {
    if (nextHostId === targetHostId) return;
    if (attachmentCount > 0 || uploading > 0) {
      toast.error("Remove the attached files first", {
        description: "They were uploaded to the current device. Attach them again after switching.",
      });
      return;
    }
    useNewSessionTarget.getState().setHost(nextHostId);
  };
  // The catalog rebuilt only when the harness list itself changes, not on every render of the box.
  const catalog = useMemo(() => modelCatalog(harnesses), [harnesses]);
  const picker =
    threadId === null
      ? newSessionPicker({
          value: newSession,
          harnesses,
          catalog,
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
  const pickerDisabled = modelPickerDisabled(picker);
  useEffect(
    () => (pickerDisabled ? undefined : registerModelPickerOpener(draftKey, () => setModelPickerOpen(true))),
    [draftKey, pickerDisabled],
  );

  // Two agents in one folder overwrite each other's work: a new session there is offered a checkout of its own.
  const threadHostsNow = useAppStore.getState().threadHosts;
  const busyHere = allThreads === null || !project ? undefined : Object.values(allThreads).find((thread) =>
    thread.cwd === project.path && !closedWithParent(allThreads, thread) && (thread.status === "working" || thread.status === "needsYou") && thread.permission !== "read-only"
    && (threadHostsNow[thread.id] ?? primaryHostId) === targetHostId);

  const isolate = async (folder: string) => {
    try {
      const { suggestedName, cannotCreate } = await api.worktrees(folder, targetHostId);
      if (cannotCreate !== null) throw new Error(cannotCreate);
      pick({ worktree: true, worktreeName: suggestedName, worktreeBase: "main" });
    } catch (error) {
      notifyFailure("Could not make a worktree", error);
    }
  };

  // A nudge never offers an agent that is signed out: there is nowhere to switch to until it is signed in.
  const nudgeSignedOut = nudge !== null && harnesses.some((info) => info.harness === nudge.harness && info.signedOut === true);
  const shownNudge = auto.suggestions && nudge !== null && !nudgeSignedOut && nudge.key.startsWith(nudgeKey + ":") && !dismissed.includes(nudge.key)
    && !working && staged === null ? nudge : null;
  const nudgeChoice = shownNudge === null ? undefined
    : catalog.find((m) => m.signedOut !== true && m.harness === shownNudge.harness && (shownNudge.model === null || m.id === shownNudge.model));

  const takeNudge = (choice: ModelChoice, key: string) => {
    picker.onPickModel(choice);
    dismiss(key);
  };
  // A session stopped at its limit shows one notice, with the way on inside it.
  const limitOffer = summary?.status === "limited" && shownNudge !== null && nudgeChoice !== undefined
    ? { choice: nudgeChoice, key: shownNudge.key, text: shownNudge.text }
    : null;

  const now = useNow();
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const otherAgents = summary?.status !== "limited" ? [] : catalog
    .filter((model, at, all) => model.signedOut !== true && model.harness !== summary.harness && all.findIndex((other) => other.harness === model.harness) === at)
    .map((model) => {
      // The model a press would switch to: its own limits, not those of the agent's other models.
      const room = agentRoom(shownUsage, model.harness, now, model.id);
      return {
        name: model.harnessName,
        room: room === null ? null : roomLabel(room, left, (time) => wakeTimeLabel(time, now)),
        onSwitch: () => picker.onPickModel(model),
      };
    });

  const sendLabel = working
    ? buttonFollowUp === "steer" ? "Steer message" : "Queue message"
    : threadId === null ? "Start the session" : "Send message";
  const sendKey = narrow ? `${modLabel}Enter` : "Enter";
  const sendTooltip = !working
    ? `Send · ${sendKey}`
    : !canSteer
      ? `${sendKey} queues · ${steeringReason ?? "Steering unavailable for this agent"}`
      : isSlash
        ? `Slash commands always queue · ${sendKey}`
        : `${sendKey} ${primaryFollowUp}s${narrow ? "" : ` · ${modLabel}Enter ${otherFollowUp}s`}`;
  const SendIcon = !working ? ArrowUp : buttonFollowUp === "steer" ? CornerDownRight : Clock;

  const cacheNotice = `cache:${nudgeKey}:${summary?.lastActivity ?? 0}`;
  const menuId = useId();
  const cacheExpired = state?.cacheExpired === true && !working && staged === null && !dismissed.includes(cacheNotice);
  const dismiss = (key: string) => setDismissed((keys) => [...keys, key]);

  // Asks the host to look at every agent again; the answer arrives as a `harnesses` event that clears the notice.
  const recheckAgents = useCallback(() => {
    void refreshHarnesses(targetHostId).catch((error: unknown) => notifyFailure("Could not check the agents again", error));
  }, [targetHostId]);
  // The user may have signed in from their own terminal: before this composer showed the agent, or on the way back to
  // this window.
  useEffect(() => {
    if (!signedOut) return;
    recheckAgents();
    window.addEventListener("focus", recheckAgents);
    return () => window.removeEventListener("focus", recheckAgents);
  }, [signedOut, effectiveHarness, recheckAgents]);

  // Prevent a file dropped just outside the message box from navigating the browser tab away from the app.
  useEffect(() => {
    const cancelFileDrop = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.preventDefault();
    };
    window.addEventListener("dragover", cancelFileDrop);
    window.addEventListener("drop", cancelFileDrop);
    return () => {
      window.removeEventListener("dragover", cancelFileDrop);
      window.removeEventListener("drop", cancelFileDrop);
    };
  }, []);

  // On a phone the strip under the box gives its room to the message while it is being typed.
  const hideContextStrip = narrow && focused;

  return (
    <TooltipProvider delayDuration={200}>
      {/* On a phone the strip's finger-sized chips already leave room under their labels, above the home indicator. */}
      <div data-composer-key={draftKey} className={cn("w-full pb-1 md:pb-4", GUTTER, hideContextStrip && "px-2")}>
        <div className="@container/composer mx-auto w-full max-w-3xl">
          <div
            onDragOver={(e) => {
              if (!Array.from(e.dataTransfer.types).includes("Files")) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(filesFromTransfer(e.dataTransfer));
            }}
            className={cn(
              "relative rounded-xl bg-card transition-colors ",
              (dragging || dropping) && "ring-1 ring-ring bg-accent/40",
            )}
          >
            <ComposerNotices>
              <Reveal>
                {threadId !== null && asked !== undefined && !beside ? (
                  // The request itself stands at the end of the conversation; the box only says it is waiting.
                  <ComposerNotice
                    icon={asked.kind === "question" ? <CircleHelp /> : <ShieldAlert />}
                    tone={asked.kind === "question" ? "info" : "warning"}
                    action={
                      <Button
                        type="button"
                        size="compact"
                        variant="secondary"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => scrollTimelineToEnd(threadId)}
                      >
                        {asked.kind === "question" ? "Jump to question" : "Jump to request"}
                      </Button>
                    }
                  >
                    {secretAsked ? "Type it on the card, not here" : asked.kind === "question" ? "Question waiting for your answer" : "Approval needed to continue"}
                    {state !== null && state.pending.length > 1 ? ` (+${state.pending.length - 1} more)` : null}
                  </ComposerNotice>
                ) : null}
              </Reveal>
              <Reveal>
                {signedOut && activeHarnessInfo && (
                  <ComposerNotice
                    icon={<HarnessLogo harness={activeHarnessInfo.harness} className="size-3" />}
                    tone="warning"
                    action={
                      <HarnessActionButton
                        harness={activeHarnessInfo.harness}
                        name={activeHarnessInfo.name}
                        kind="signIn"
                        variant="default"
                        onAction={setTerminalAction}
                      />
                    }
                  >
                    <span className="font-medium text-foreground">{activeHarnessInfo.name}</span> is signed out. Sign in to send messages.
                  </ComposerNotice>
                )}
              </Reveal>
              <SessionStatusNotice
                thread={threadId === null ? undefined : summary}
                others={otherAgents}
                offer={limitOffer === null ? null : { name: limitOffer.choice.harnessName, room: otherAgents.find((agent) => agent.name === limitOffer.choice.harnessName)?.room ?? null, reason: limitOffer.text, onSwitch: () => takeNudge(limitOffer.choice, limitOffer.key) }}
              />
              <Reveal>
                {shownNudge !== null && limitOffer === null && !(cacheExpired && state.coldPivot) ? (
                  <ComposerNotice
                    icon={<ArrowLeftRight />}
                    tone="warning"
                    title={shownNudge.text}
                    action={nudgeChoice ? (
                      <Button size="xs" variant="secondary" onClick={() => takeNudge(nudgeChoice, shownNudge.key)}>
                        Switch to {nudgeChoice.harnessName}
                      </Button>
                    ) : undefined}
                    onDismiss={() => dismiss(shownNudge.key)}
                    dismissLabel="Dismiss suggestion"
                  >
                    {shownNudge.text}
                  </ComposerNotice>
                ) : null}
              </Reveal>
              <Reveal>
                {cacheExpired && (shownNudge === null || limitOffer !== null || state.coldPivot === true) ? (
                  <CacheExpiredNotice
                    threadId={threadId}
                    usedTokens={summary?.context?.used ?? 0}
                    coldPivot={state.coldPivot === true}
                    onDismiss={() => dismiss(cacheNotice)}
                  />
                ) : null}
              </Reveal>

              <Reveal>
                {offlineHostName !== null && (
                  <ComposerNotice
                    icon={<WifiOff />}
                    tone="warning"
                    title={
                      remoteHost?.away === "needsHttps"
                        ? `${offlineHostName} is up, but a browser can only open it over HTTPS. Check Remote access in Settings > Devices.`
                        : undefined
                    }
                  >
                    <span className="font-medium text-foreground">{offlineHostName}</span>{" "}
                    {threadId === null
                      ? "is offline. Session starts when it reconnects."
                      : remoteHost?.away === "needsHttps"
                        ? "needs HTTPS to open here."
                        : remoteHost?.away === "notConnected"
                          ? "is not connected here yet."
                          : checkpoint !== null
                            ? `is offline. Checkpoint from ${new Date(checkpoint).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Choose a device below to continue.`
                            : unreachable ? "is offline. No checkpoint cached here yet." : "is offline. Messages send when it reconnects."}
                  </ComposerNotice>
                )}
              </Reveal>

              <Reveal>
                {threadId === null && !unreachable && harnesses.length > 0 && newSession.harness === null && (
                  <ComposerNotice
                    icon={<Bot />}
                    tone="warning"
                    action={
                      <Button type="button" variant="outline" size="xs" onClick={() => runCommand("settings.harnesses")}>
                        Set up agents
                      </Button>
                    }
                  >
                    No coding agent is ready yet. Install or sign in to one to start a chat.
                  </ComposerNotice>
                )}
              </Reveal>

              <Reveal>
                {busyHere !== undefined && newSession.worktreeName === null && !newSession.worktree && !dismissed.includes(`shared:${busyHere.id}`) && (
                  <ComposerNotice
                    icon={<GitBranch />}
                    action={
                      <Button type="button" size="xs" variant="secondary" onClick={() => void isolate(project!.path)}>
                        Use a new worktree
                      </Button>
                    }
                    onDismiss={() => dismiss(`shared:${busyHere.id}`)}
                    dismissLabel="Dismiss"
                  >
                    <span className="font-medium text-foreground">{busyHere.title}</span> is working in this folder.
                  </ComposerNotice>
                )}
              </Reveal>

              <Reveal>
                {staged && threadId !== null && (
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
                )}
              </Reveal>

              <Reveal>
                {uploading > 0 && (
                  <ComposerNotice icon={<Spinner />}>
                    Uploading {plural(uploading, "file")} before sending
                  </ComposerNotice>
                )}
              </Reveal>
            </ComposerNotices>

            <MessageEditor
              ref={editorRef}
              label={threadId === null ? "First message" : beside ? "Message the session beside" : "Message the agent"}
              placeholder={secretAsked ? "Message the agent, no secrets here…" : state?.pending.length ? "Or send the agent a message instead…" : !working ? "Ask anything…" : primaryFollowUp === "steer" ? "Steer the agent while it works…" : "Queue a message for after this turn…"}
              enterKeyHint={narrow ? "enter" : "send"}
              initial={initial}
              empty={empty}
              // A waiting request answers to the digits, which a focused box would take as text.
              autoFocus={!beside && summary?.status !== "needsYou"}
              menuControls={openMenu !== null ? menuId : undefined}
              activeOptionId={openMenu !== null && rows.length > 0 ? `${menuId}-row-${highlighted}` : undefined}
              onChange={(isEmpty, attachments, slash, attachmentList) => {
                setEmpty(isEmpty);
                setAttachmentCount(attachments);
                setIsSlash(slash);
                reconcilePreviews(attachmentList);
                scheduleDraftSave(isEmpty);
                if (!isEmpty) startAhead();
              }}
              onTrigger={(trigger, selecting) => {
                if (trigger === null ? !selecting : trigger.from !== dismissedAt.current) dismissedAt.current = null;
                const dismissed = dismissedAt.current !== null;
                setMenu((cur) => {
                  if (trigger === null || dismissed) return null;
                  const opened = cur?.kind === trigger.kind && cur.from === trigger.from ? cur : null;
                  // Other letters are another list, so the highlight goes back to its top.
                  const same = opened?.query === trigger.query ? opened : null;
                  return {
                    ...trigger,
                    index: same?.index ?? 0,
                    moved: same?.moved ?? false,
                    activity: opened?.activity
                      ?? Object.fromEntries(Object.values(useAppStore.getState().threads).map((t) => [t.id, t.lastActivity])),
                  };
                });
              }}
              onKeyDown={onKeyDown}
              onFiles={addFiles}
              onFocus={() => {
                // Only the text editor counts as "focused": a chip that gets focus back after its drawer closes
                // must not keep the context strip hidden.
                setFocused(true);
                drainPending();
              }}
              onBlur={() => {
                setFocused(false);
                flushDraft();
              }}
            />

            <div
              onMouseDown={(e) => {
                // Keep focus inside the composer when tapping toolbar controls so hiding/showing the context strip
                // never shifts the button out from under the pointer before `click` fires.
                e.preventDefault();
              }}
              className="flex items-center gap-2 pt-1.5 pr-3 pb-1.5 pl-2.5 tight:gap-0.5 md:pr-4 md:pb-3 md:pl-2"
            >
              <ModelPicker
                picker={{ ...picker, usage, shownUsage }}
                appearance="composer"
                open={modelPickerOpen}
                onOpenChange={setModelPickerOpen}
              />
              <PermissionChip
                value={threadId === null ? newSession.permission : (summary?.permission ?? null)}
                allowed={activeHarnessInfo?.permissions}
                // Also where the host can't, for a session that came from one that can: it runs again once it is off.
                {...((canHold || summary?.projectOnly === true) && {
                  projectOnly: threadId === null ? readSetting(settings, "new_session.project_only") === true : summary?.projectOnly === true,
                })}
                onProjectOnly={(on) => {
                  // The last choice is what new sessions start with.
                  writeSetting("new_session.project_only", on, targetHostId);
                  if (threadId === null) return;
                  const rollback = patchThreadOptimistic(threadId, { projectOnly: on });
                  void api.setThreadProjectOnly(threadId, on).catch((error: unknown) => {
                    rollback?.();
                    notifyFailure("Could not change where it may write", error);
                  });
                }}
                onPick={(permission) => {
                  if (threadId === null) return pick({ permission });
                  const rollback = patchThreadOptimistic(threadId, { permission });
                  void api.setThreadPermission(threadId, permission).catch((error: unknown) => {
                    rollback?.();
                    notifyFailure("Could not change the permission mode", error);
                  });
                }}
              />

              <div className="ms-auto flex shrink-0 items-center gap-1.5">
                {threadId !== null && summary?.parentId === null && summary.closedAt === null && targetHostId !== null && (
                  <HexToggle threadId={threadId} hostId={targetHostId} />
                )}
                <button
                  type="button"
                  aria-label="Attach files"
                  title="Attach files, or paste and drop them"
                  onClick={() => fileInputRef.current?.click()}
                  className={cn(BOX_BUTTON, "rounded-md text-muted-foreground hover:bg-row-hover hover:text-foreground")}
                >
                  <Paperclip className="size-5" aria-hidden="true" />
                </button>

                {stoppable && (
                  <RoundButton
                    aria-label={stopping ? "Stopping the turn" : "Stop the turn"}
                    tooltip={stopping ? "Stopping…" : "Stop · Esc in the session"}
                    onClick={() => void interruptThread(threadId)}
                    className="border border-destructive-subtle-border bg-destructive-solid text-destructive-solid-foreground hover:bg-destructive-solid-hover"
                  >
                    {stopping ? <Spinner className="size-4" /> : <Square aria-hidden className="size-3.5 fill-current" />}
                  </RoundButton>
                )}
                {/* A running turn can be stopped with a message half written; with nothing written there is nothing to send. */}
                {stoppable && nothingToSend ? null : (
                  <RoundButton
                    aria-label={sendLabel}
                    aria-busy={sending || undefined}
                    tooltip={sendTooltip}
                    disabled={!canSend}
                    onClick={() => void submit(working ? buttonFollowUp : "send")}
                    className="bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-30"
                  >
                    {sending ? (
                      <Spinner className="size-4" />
                    ) : (
                      <SendIcon className={SendIcon === ArrowUp ? "size-5" : "size-4"} aria-hidden="true" />
                    )}
                  </RoundButton>
                )}
              </div>
            </div>

            {openMenu && (
              <ComposerMenu
                id={menuId}
                kind={openMenu.kind}
                symbols={openMenu.kind === "mention" && openMenu.query.startsWith("#")}
                searching={searching}
                pickKey={enterSends ? "Tab" : "Enter"}
                rows={rows}
                index={highlighted}
                onPick={accept}
                onHighlight={(index) => setMenu((cur) => (cur ? { ...cur, index } : cur))}
              />
            )}

            <input
              ref={fileInputRef}
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                addFiles(files);
              }}
            />
          </div>

          {!hideContextStrip && (
            <div className="mt-2 flex items-center gap-1.5 px-1 md:px-2 tight:gap-0.5">
              <DeviceChip
                environments={threadId === null ? orderedEnvironments : undefined}
                value={targetHostId}
                locked={threadId !== null}
                remoteName={remoteHostName}
                onPick={pickDevice}
                threadId={threadId}
                working={working}
              />
              <ProjectChip
                projects={projects}
                value={projectless ? null : threadId === null ? newSession.projectId : (summary?.projectId ?? null)}
                hostId={targetHostId}
                locked={threadId !== null && (summary === undefined || summary.parentId !== null || offlineHostName !== null)}
                busy={working}
                offerNone={threadId === null}
                onPick={(projectId) =>
                  threadId === null
                    ? pick({ projectId: projectId ?? NO_PROJECT, worktree: false, worktreeName: null })
                    : projectId !== null && moveToProject(projectId)
                }
              />
              {!projectless && (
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
              )}
            </div>
          )}
        </div>
      </div>
      {/* Outside the signed-out notice's conditional: a sign-in terminal stays mounted after the agent is signed in. */}
      <HarnessTerminal
        action={terminalAction}
        hostId={targetHostId}
        onClose={() => setTerminalAction(null)}
        onNextAction={setTerminalAction}
        onFinished={recheckAgents}
      />
    </TooltipProvider>
  );
}
