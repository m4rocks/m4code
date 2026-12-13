import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { restoreToThread } from "@/runtime/selection";
import { startNewSession } from "@/sessions/newSession";

/**
 * What the installed app was opened to do: its "New session" shortcut (`?new=1`), another app's share sheet
 * (`share_target`, `?share_title=…&share_text=…&share_url=…`), which opens a new session with what was shared in its
 * box, or a tapped notice while the app was closed (`?thread=…`, from `sw.js`).
 */
export type LaunchIntent = { kind: "new"; text: string } | { kind: "thread"; id: string };

const PARAMS = ["new", "share_title", "share_text", "share_url", "thread"] as const;

/** Reads the intent from a launch URL; null for an ordinary launch. */
export function parseLaunchIntent(search: string): LaunchIntent | null {
  const params = new URLSearchParams(search);
  const thread = params.get("thread");
  if (thread) return { kind: "thread", id: thread };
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
  // Off the address bar, so a reload does not start a second session.
  const url = new URL(location.href);
  for (const name of PARAMS) url.searchParams.delete(name);
  history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  // Named now, before the runtime starts, so the first host to list it is where it opens (`tryRestoreSelection`).
  if (intent.kind === "thread") restoreToThread(intent.id);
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

/** A notice tapped while the app is open: `sw.js` focuses this window and names the session. */
export function listenForOpenedNotices(onOpen: (threadId: string) => void): () => void {
  const worker = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  if (worker === undefined) return () => {};
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; threadId?: unknown } | null;
    if (data?.type === "openThread" && typeof data.threadId === "string") onOpen(data.threadId);
  };
  worker.addEventListener("message", onMessage);
  return () => worker.removeEventListener("message", onMessage);
}
