import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { dropSearchParams } from "@/lib/url";
import { adoptPushSubscription } from "@/runtime/push";
import { restoreToThread } from "@/runtime/selection";
import { startNewSession } from "@/sessions/newSession";

/**
 * What the installed app was opened to do: its "New session" shortcut (`?new=1`), another app's share sheet
 * (`share_target`, `?share_title=…&share_text=…&share_url=…`), which opens a new session with what was shared in its
 * box, or a tapped notice while the app was closed (`?thread=…&host=…`, from `sw.js`).
 */
export type LaunchIntent = { kind: "new"; text: string } | { kind: "thread"; id: string; hostId?: string };

const PARAMS = ["new", "share_title", "share_text", "share_url", "thread"] as const;

/** Reads the intent from a launch URL; null for an ordinary launch. A `host` alone is a pairing link
 * (`?host=…&code=…`), not an intent: only a `thread` carries one. */
export function parseLaunchIntent(search: string): LaunchIntent | null {
  const params = new URLSearchParams(search);
  const thread = params.get("thread");
  if (thread) {
    const hostId = params.get("host") || undefined;
    return hostId === undefined ? { kind: "thread", id: thread } : { kind: "thread", id: thread, hostId };
  }
  if (!PARAMS.some((name) => params.has(name))) return null;
  // Apps fill these unevenly (Android often puts the link in `text`), so every non-empty part goes in, once.
  const parts: string[] = [];
  for (const name of ["share_title", "share_text", "share_url"] as const) {
    const value = params.get(name)?.trim() ?? "";
    if (value.length > 0 && !parts.includes(value)) parts.push(value);
  }
  return { kind: "new", text: parts.join("\n\n") };
}

function takeLaunchIntent(): LaunchIntent | null {
  const intent = parseLaunchIntent(location.search);
  if (intent === null) return null;
  // Off the address bar, so a reload does not start a second session. The `host` goes too, but only beside the
  // `thread` that gave it meaning: alone it belongs to a pairing link and stays.
  dropSearchParams(intent.kind === "thread" ? [...PARAMS, "host"] : PARAMS);
  // Named now, before the runtime starts, so the host that lists it is where it opens (`tryRestoreSelection`).
  if (intent.kind === "thread") restoreToThread(intent.id, intent.hostId);
  return intent;
}

/** Read once, when the app loads. */
export const launchIntent: LaunchIntent | null = typeof location === "undefined" ? null : takeLaunchIntent();

let applied = false;

/** Does what the launch asked for. Once per page, however often the shell mounts. */
export function applyLaunchIntent(): void {
  if (launchIntent?.kind !== "new" || applied) return;
  applied = true;
  startNewSession(null);
  if (launchIntent.text.length > 0) useComposerDraft.getState().insert(NEW_SESSION_DRAFT, { kind: "text", text: launchIntent.text });
}

/**
 * Messages while the app is open: `sw.js` or the desktop shell's preload brings this window up and names the session
 * (and, from `sw.js`, the host that owns it), and a push subscription the browser rotated is adopted into the stored row.
 */
export function listenForOpenedNotices(onOpen: (threadId: string, hostId: string | null) => void): () => void {
  const worker = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; threadId?: unknown; hostId?: unknown; subscription?: unknown } | null;
    if (data?.type === "openThread" && typeof data.threadId === "string") {
      onOpen(data.threadId, typeof data.hostId === "string" ? data.hostId : null);
    } else if (data?.type === "pushchanged") {
      adoptRotatedPush(data.subscription);
    }
  };
  // The preload speaks from this very window; a message from any other is not the shell's.
  const onWindowMessage = (event: MessageEvent) => {
    if (event.source === window) onMessage(event);
  };
  worker?.addEventListener("message", onMessage);
  window.addEventListener("message", onWindowMessage);
  return () => {
    worker?.removeEventListener("message", onMessage);
    window.removeEventListener("message", onWindowMessage);
  };
}

/**
 * Adopts a subscription the browser rotated on its own (`pushsubscriptionchange` in `sw.js`). The worker can post
 * only the subscription's JSON, so the shape `adoptPushSubscription` reads is rebuilt from it. Best-effort: the
 * next host connect re-registers whatever the browser holds (`registerPush`).
 */
function adoptRotatedPush(json: unknown): void {
  const posted = json as { endpoint?: unknown } | null;
  if (typeof posted?.endpoint !== "string") return;
  const subscription = { endpoint: posted.endpoint, toJSON: () => posted } as unknown as PushSubscription;
  void adoptPushSubscription(subscription, { notifyHosts: true }).catch(() => undefined);
}
