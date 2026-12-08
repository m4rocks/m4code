import { GitCompare, RotateCcw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { RewindDialog } from "@/chat/RewindDialog";
import { useEditor } from "@/editor/editorStore";
import type { Checkpoint } from "@/protocol/Checkpoint";
import { api } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";

import { firstLine, formatRelative } from "./format.logic";
import { PanelSection } from "./PanelSection";
import { IconAction } from "./parts";
import { useNow } from "./useNow";

/**
 * The turns of a session, newest first: each checkpoints the tree as it was before that turn started, so a turn
 * can be looked at as a diff or cut away, files and all.
 */

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface TurnsSectionProps {
  threadId: string;
  checkpoints: Checkpoint[];
}

export function TurnsSection({ threadId, checkpoints }: TurnsSectionProps) {
  const now = useNow();
  const [rewinding, setRewinding] = useState<Checkpoint | null>(null);
  const [restoreFiles, setRestoreFiles] = useState(true);
  const [busy, setBusy] = useState(false);

  if (checkpoints.length === 0) return null;
  const turns = [...checkpoints].sort((left, right) => right.ordinal - left.ordinal);

  const viewChanges = (checkpoint: Checkpoint) => {
    useEditor.getState().open({ kind: "checkpoint", threadId, ordinal: checkpoint.ordinal });
    if (!useShellLayout.getState().editorOpen) useShellLayout.getState().toggleEditor();
  };

  const openRewind = (checkpoint: Checkpoint) => {
    setRestoreFiles(true);
    setRewinding(checkpoint);
  };

  const rewind = () => {
    const target = rewinding;
    if (target === null) return;
    setBusy(true);
    api.rewindThread(threadId, target.ordinal, restoreFiles).then(
      () => {
        setBusy(false);
        setRewinding(null);
        toast.success(restoreFiles ? "Rewound, files restored" : "Rewound, files kept");
      },
      (cause: unknown) => {
        setBusy(false);
        toast.error("Cannot rewind", { description: messageOf(cause) });
      },
    );
  };

  return (
    <PanelSection title="Turns" badge={turns.length}>
      <ul className="flex flex-col">
        {turns.map((checkpoint) => {
          const prompt = firstLine(checkpoint.prompt);
          return (
            <li
              key={checkpoint.ordinal}
              className="group flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-row-hover"
            >
              <button
                type="button"
                onClick={() => viewChanges(checkpoint)}
                title={checkpoint.prompt}
                className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md text-left outline-none focus-visible:ring-[2px] focus-visible:ring-ring/50"
              >
                <span className="flex w-full items-center gap-1.5">
                  <span className="shrink-0 font-mono text-[10px] text-subtle-foreground tabular-nums">
                    #{checkpoint.ordinal + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">{prompt || "No prompt"}</span>
                </span>
                <span className="text-[10px] text-subtle-foreground">{formatRelative(checkpoint.createdAt, now)}</span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                <IconAction
                  icon={GitCompare}
                  label="View the changes from this turn"
                  onClick={() => viewChanges(checkpoint)}
                />
                <IconAction icon={RotateCcw} label="Rewind to here" onClick={() => openRewind(checkpoint)} />
              </div>
            </li>
          );
        })}
      </ul>

      <RewindDialog
        open={rewinding !== null}
        title={`Rewind to before turn ${rewinding === null ? "" : (rewinding.ordinal + 1).toString()}?`}
        prompt={rewinding?.prompt ?? null}
        restoreFiles={restoreFiles}
        onRestoreFilesChange={setRestoreFiles}
        busy={busy}
        onOpenChange={(open) => {
          if (!open) setRewinding(null);
        }}
        onConfirm={rewind}
      />
    </PanelSection>
  );
}
