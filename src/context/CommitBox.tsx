import { ArrowUp, GitCommitHorizontal, GitPullRequest, Sparkles } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import type { GitStatus } from "@/protocol/GitStatus";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Textarea } from "@/ui/textarea";

import { IconAction } from "./parts";

/**
 * The commit box: a message (written by you or by the host), then commit, push, and open a pull request. Every
 * action refreshes the working tree when it succeeds, because the files it touched are no longer what they were.
 */

type Busy = "generate" | "commit" | "commitAndPush" | "push" | "pr" | null;

export interface CommitBoxProps {
  cwd: string;
  threadId: string;
  status: GitStatus;
  onChanged: () => void;
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function CommitBox({ cwd, threadId, status, onChanged }: CommitBoxProps) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");

  const dirty = status.files.length > 0;
  const ready = message.trim().length > 0 && dirty && busy === null;
  // A branch with no upstream has something to publish even when nothing local is waiting to go out.
  const canPush = status.ahead > 0 || status.upstream === null;

  const succeed = (summary: string) => {
    setBusy(null);
    setError(null);
    toast.success(summary);
    onChanged();
  };

  const fail = (cause: unknown) => {
    setBusy(null);
    setError(reason(cause));
  };

  const generate = () => {
    setBusy("generate");
    setError(null);
    api.generateCommitMessage(cwd).then((text) => {
      setBusy(null);
      setMessage(text);
    }, fail);
  };

  const commit = (push: boolean) => {
    setBusy(push ? "commitAndPush" : "commit");
    setError(null);
    api.commit(cwd, message.trim(), push).then((summary) => {
      setMessage("");
      succeed(summary);
    }, fail);
  };

  const pushBranch = () => {
    setBusy("push");
    setError(null);
    api.push(cwd).then(succeed, fail);
  };

  const openPr = () => {
    setPrTitle(message.trim().split("\n")[0] ?? "");
    setPrBody("");
    setError(null);
    setPrOpen(true);
  };

  const createPr = () => {
    setBusy("pr");
    setError(null);
    api.createPr(cwd, prTitle.trim(), prBody.trim(), threadId).then(
      (url) => {
        succeed(`Pull request open: ${url}`);
        setPrOpen(false);
      },
      (cause: unknown) => {
        fail(cause);
        setPrOpen(false);
      },
    );
  };

  return (
    <div className="flex flex-col gap-1 px-1 pt-1">
      <div className="flex items-center gap-1">
        <Input
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && ready) commit(false);
          }}
          placeholder="Commit message"
          aria-label="Commit message"
          className="h-6 min-w-0 flex-1 rounded-md bg-inset px-2 text-xs shadow-none placeholder:text-subtle-foreground"
        />
        <IconAction
          icon={Sparkles}
          label="Generate commit message"
          onClick={generate}
          disabled={!dirty || busy !== null}
        />
      </div>
      <div className="flex items-center gap-1">
        <Button size="xs" className="flex-1" disabled={!ready} onClick={() => commit(false)}>
          <GitCommitHorizontal aria-hidden="true" />
          Commit
        </Button>
        <Button size="xs" variant="secondary" className="flex-1" disabled={!ready} onClick={() => commit(true)}>
          <ArrowUp aria-hidden="true" />
          Commit &amp; push
        </Button>
      </div>
      <div className="flex items-center gap-1">
        <Button
          size="xs"
          variant="ghost"
          className="flex-1 text-muted-foreground"
          disabled={busy !== null || !canPush}
          onClick={pushBranch}
        >
          <ArrowUp aria-hidden="true" />
          Push{status.ahead > 0 ? ` ${status.ahead}` : ""}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="flex-1 text-muted-foreground"
          disabled={busy !== null}
          onClick={openPr}
        >
          <GitPullRequest aria-hidden="true" />
          Create PR
        </Button>
      </div>
      {error !== null && <p className="px-0.5 text-[10px] leading-4 text-destructive">{error}</p>}

      <Dialog open={prOpen} onOpenChange={setPrOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Open a pull request</DialogTitle>
            <DialogDescription>The commit on this branch becomes a pull request against the upstream.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Input
              value={prTitle}
              onChange={(event) => setPrTitle(event.target.value)}
              placeholder="Title"
              aria-label="Pull request title"
            />
            <Textarea
              value={prBody}
              onChange={(event) => setPrBody(event.target.value)}
              placeholder="What changed, and why"
              aria-label="Pull request body"
              rows={5}
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPrOpen(false)}>
              Cancel
            </Button>
            <Button disabled={prTitle.trim().length === 0 || busy !== null} onClick={createPr}>
              Create pull request
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
