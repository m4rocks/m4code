import { ArrowUpFromLine, GitCommitHorizontal, Sparkles } from "lucide-react";
import { memo, useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import type { FileDiff } from "@/protocol/FileDiff";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";
import { Textarea } from "@/ui/textarea";

/**
 * The foot of a review: a message, and the commit of the files ticked above it. An empty message is written by the
 * text generation model as part of the commit, as the side panel's one press does.
 *
 * The message lives here, not in the diff above it: typing must not re-run the diff's parse over every file.
 */
export const CommitBar = memo(function CommitBar({ cwd, hostId, branch, paths, reviewed, count, of, quiet, onDone }: {
  cwd: string;
  hostId: string | null;
  branch: string | null;
  /** The ticked files, old names of renamed ones included. */
  paths: string[];
  reviewed: FileDiff[];
  count: number;
  of: number;
  /** Comments wait to be sent, so committing is not the next step. */
  quiet: boolean;
  onDone: () => void;
}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"write" | "commit" | "push" | null>(null);

  const run = async (kind: "write" | "commit" | "push") => {
    setBusy(kind);
    try {
      const text = kind !== "write" && message.trim() !== "" ? message : await api.generateCommitMessage(cwd, hostId, paths);
      if (kind === "write") {
        setMessage(text);
        return;
      }
      toast.success(await api.commit(cwd, text, kind === "push", hostId, paths, reviewed));
      setMessage("");
      onDone();
    } catch (cause) {
      toast.error(kind === "write" ? "Could not write a message" : "Could not commit", { description: messageOf(cause) });
    } finally {
      setBusy(null);
    }
  };
  const idle = busy === null && count > 0;

  return (
    <form
      aria-label="Commit"
      className="flex shrink-0 flex-col gap-2 border-t border-panel-border bg-card-header p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (idle) void run("commit");
      }}
    >
      <Textarea
        disabled={busy !== null}
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !idle) return;
          event.preventDefault();
          void run("commit");
        }}
        aria-label="Commit message"
        placeholder="Commit message (optional)"
        rows={1}
        className="max-h-40 min-h-9 resize-none py-2 text-sm md:text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-2sm text-muted-foreground max-md:basis-full">
          {count === 0 ? "Tick a file to commit it" : `${count === of ? (of === 1 ? "1 file" : `All ${of} files`) : `${count} of ${of} files`}${branch === null ? "" : ` to ${branch}`}`}
        </span>
        <Button type="button" size="sm" variant="ghost" aria-label="Write message" title="Write message" disabled={!idle} className="text-muted-foreground" onClick={() => void run("write")}>
          {busy === "write" ? <Spinner /> : <Sparkles aria-hidden />}
          <span className="max-md:sr-only">Write message</span>
        </Button>
        <Button type="button" size="sm" variant="secondary" className="max-md:flex-1" disabled={!idle} onClick={() => void run("push")}>
          {busy === "push" ? <Spinner /> : <ArrowUpFromLine aria-hidden />}
          Commit &amp; Push
        </Button>
        <Button type="submit" size="sm" variant={quiet ? "secondary" : "default"} className="max-md:flex-1" disabled={!idle}>
          {busy === "commit" ? <Spinner /> : <GitCommitHorizontal aria-hidden />}
          Commit
        </Button>
      </div>
    </form>
  );
});
