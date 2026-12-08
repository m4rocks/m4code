import { RefreshCw } from "lucide-react";

import { useEditor } from "@/editor/editorStore";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useShellLayout } from "@/shell/layout";

import { BranchSwitcher } from "./BranchSwitcher";
import { ChangedFilesTree } from "./ChangedFilesTree";
import { CommitBox } from "./CommitBox";
import { PanelSection } from "./PanelSection";
import { EmptyLine, IconAction } from "./parts";
import { useGitStatus } from "./useGitStatus";

/**
 * The session folder's working tree: what changed, the branch, and the commit box that turns the change into a
 * commit, a push, or a pull request. A file opens as a diff in the editor pane.
 */

export interface ChangesSectionProps {
  thread: ThreadSummary;
  threadStatus: ThreadStatus;
}

export function ChangesSection({ thread, threadStatus }: ChangesSectionProps) {
  const git = useGitStatus(thread.cwd, threadStatus);
  const status = git.status;
  const files = status?.files ?? [];

  const openDiff = (path: string) => {
    useEditor.getState().open({ kind: "diff", cwd: thread.cwd, path });
    if (!useShellLayout.getState().editorOpen) useShellLayout.getState().toggleEditor();
  };

  return (
    <PanelSection
      title="Changes"
      badge={status === null ? undefined : files.length === 0 ? "clean" : files.length}
      actions={<IconAction icon={RefreshCw} label="Refresh the working tree" onClick={git.reload} />}
    >
      {git.error !== null && <EmptyLine>{git.error}</EmptyLine>}
      {git.error === null && status === null && (
        <EmptyLine>{git.loading ? "Reading the working tree…" : "No working tree here."}</EmptyLine>
      )}
      {status !== null && (
        <>
          {files.length === 0 ? (
            <EmptyLine>Nothing changed since the last commit.</EmptyLine>
          ) : (
            <ChangedFilesTree files={files} onOpenFile={openDiff} />
          )}
          <div className="mt-1 flex flex-col gap-0.5">
            <BranchSwitcher cwd={thread.cwd} status={status} onChanged={git.reload} />
            <CommitBox cwd={thread.cwd} threadId={thread.id} status={status} onChanged={git.reload} />
          </div>
        </>
      )}
    </PanelSection>
  );
}
