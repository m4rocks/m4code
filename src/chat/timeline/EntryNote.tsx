import {
  ArrowLeftRight,
  CornerDownRight,
  FolderGit2,
  MessageCircleQuestion,
  MessagesSquare,
  Play,
  RefreshCw,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";

import type { EntryOrigin } from "@/protocol/EntryOrigin";
import { useSelection } from "@/runtime/selection";

/**
 * The quiet line above a user message that did not come from the composer the usual way: steered into a running
 * turn, sent by another session or by m4code itself, a retry, or answering a question the agent asked without waiting.
 * Each kind of origin is one entry in `NOTES`, so a new one is a line there.
 */

interface Note {
  icon: LucideIcon;
  label: string;
  /** A session the note names, opened by clicking its name. */
  session?: { id: string; title: string };
}

const NOTES: { [K in EntryOrigin["kind"]]: (origin: Extract<EntryOrigin, { kind: K }>) => Note } = {
  steer: () => ({ icon: CornerDownRight, label: "Steered" }),
  session: (origin) => ({ icon: MessagesSquare, label: "From", session: { id: origin.id, title: origin.title } }),
  answer: () => ({ icon: MessageCircleQuestion, label: "Answer to the agent's question" }),
  worktree: (origin) => ({ icon: FolderGit2, label: `Continued in ${origin.label}` }),
  limitHandoff: (origin) => ({ icon: ArrowLeftRight, label: `Handed off to ${origin.harness} after the usage limit` }),
  githubCleanup: () => ({ icon: Play, label: "Cleaning up before closing" }),
  check: () => ({ icon: SquareTerminal, label: "Background call finished" }),
  limitResume: () => ({ icon: Play, label: "Resumed after the usage window reset" }),
  startupResume: () => ({ icon: Play, label: "Resumed on startup" }),
  retry: (origin) => {
    const changes = [origin.model, origin.thinking ? `${origin.thinking} thinking` : null].filter(Boolean);
    return { icon: RefreshCw, label: changes.length > 0 ? `Retry with ${changes.join(" and ")}` : "Retry" };
  },
};

export function entryNote(origin: EntryOrigin): Note | null {
  // Older hosts can still send the former spelling, and a newer host may introduce an origin this client doesn't know.
  const kind: string = origin.kind === ("steerRestart" as string) ? "steer" : origin.kind;
  if (!Object.hasOwn(NOTES, kind)) return null;
  return (NOTES[kind as EntryOrigin["kind"]] as (origin: EntryOrigin) => Note)(origin);
}

export function EntryNote({ origin }: { origin: EntryOrigin }) {
  const note = entryNote(origin);
  if (note === null) return null;
  const Icon = note.icon;
  return (
    <div className="flex min-w-0 items-center justify-end gap-[5px] px-[4px] text-[12.5px] text-subtle-foreground">
      <Icon aria-hidden className="size-[13px] shrink-0" />
      <span className="shrink-0">{note.label}</span>
      {note.session === undefined ? null : (
        <button
          type="button"
          title={`Open ${note.session.title}`}
          onClick={() => useSelection.getState().select(note.session!.id)}
          className="min-w-0 truncate rounded-sm text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
        >
          {note.session.title}
        </button>
      )}
    </div>
  );
}
