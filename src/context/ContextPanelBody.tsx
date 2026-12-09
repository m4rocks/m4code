import {
  ArrowDownToLine,
  FileCode,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { recentProjectId } from "@/composer/controls.logic";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { runCommand } from "@/shell/commands";
import { useShellLayout } from "@/shell/layout";
import { ScrollArea } from "@/ui/scroll-area";

import { formatCost, formatPercent, formatTokens } from "./format.logic";
import { Meter } from "./parts";
import { PlanSection } from "./PlanSection";
import { contextFraction } from "./usage.logic";
import { useGitStatus } from "./useGitStatus";

/**
 * The right sidebar, as the old app drew it: the actions on the folder in front of you (the open session's, or on
 * the Welcome screen the project a new session would start in), the agent's plan, and the session's status.
 */

type GitOp = "commit" | "pull";

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function Label({ children }: { children: string }) {
  return <h3 className="px-2 pb-1 text-[11px] font-medium text-subtle-foreground">{children}</h3>;
}

function ActionRow({
  icon: Icon,
  label,
  busy = false,
  disabled = false,
  active = false,
  onClick,
}: {
  icon: LucideIcon;
  label: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={onClick}
      className={cn(
        "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm outline-none transition-colors",
        "hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:text-subtle-foreground",
        active ? "text-foreground" : "text-foreground/85",
      )}
    >
      {busy ? (
        <Loader2 aria-hidden className="size-4 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

function useTargetFolder(): { cwd: string | null; threadStatus: Parameters<typeof useGitStatus>[1] } {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const targetId = useNewSessionTarget((state) => state.projectId);
  if (thread) return { cwd: thread.cwd, threadStatus: thread.status };
  const projectId =
    projects.some((project) => project.id === targetId) ? targetId : recentProjectId(projects, Object.values(threads));
  return { cwd: projects.find((project) => project.id === projectId)?.path ?? null, threadStatus: null };
}

function Actions() {
  const { cwd, threadStatus } = useTargetFolder();
  const git = useGitStatus(cwd, threadStatus);
  const expanded = useShellLayout((state) => state.expanded);
  const terminalOpen = useShellLayout((state) => state.terminalOpen);
  const [busy, setBusy] = useState<GitOp | null>(null);

  const status = git.status;
  const dirty = (status?.files.length ?? 0) > 0;
  const ahead = status?.ahead ?? 0;
  const isRepo = status !== null;
  const nothing = isRepo && !dirty && ahead === 0;

  const run = async (op: GitOp, work: () => Promise<string>, failure: string) => {
    setBusy(op);
    try {
      toast.success(await work());
    } catch (cause) {
      toast.error(failure, { description: describe(cause) });
    } finally {
      setBusy(null);
      git.reload();
    }
  };

  const commitAndPush = (folder: string) =>
    run(
      "commit",
      async () => {
        // Committed work only needs pushing; otherwise the message is written for the change, as the old app did.
        if (!dirty) return api.push(folder);
        const message = await api.generateCommitMessage(folder);
        return api.commit(folder, message, true);
      },
      "Could not commit and push",
    );

  return (
    <section className="flex flex-col px-2 py-3">
      <Label>Actions</Label>
      {cwd !== null && isRepo ? (
        <>
          <ActionRow
            icon={GitCommitHorizontal}
            label={
              busy === "commit" ? (
                "Committing…"
              ) : nothing ? (
                <>
                  Commit & push <span className="text-subtle-foreground">· nothing to commit</span>
                </>
              ) : (
                "Commit & push"
              )
            }
            busy={busy === "commit"}
            disabled={busy !== null || nothing}
            onClick={() => void commitAndPush(cwd)}
          />
          <ActionRow
            icon={ArrowDownToLine}
            label={busy === "pull" ? "Pulling…" : "Pull"}
            busy={busy === "pull"}
            disabled={busy !== null}
            onClick={() => void run("pull", () => api.pull(cwd), "Could not pull")}
          />
        </>
      ) : null}
      <ActionRow
        icon={FileCode}
        label="Editor mode"
        active={expanded === "editor"}
        onClick={() => useShellLayout.getState().toggleExpanded("editor")}
      />
      <ActionRow
        icon={SquareTerminal}
        label={terminalOpen ? "Hide terminal" : "Show terminal"}
        active={terminalOpen}
        onClick={() => useShellLayout.getState().toggleTerminal()}
      />
      <ActionRow icon={GitPullRequest} label="GitHub" disabled={cwd === null} onClick={() => runCommand("github.open")} />
    </section>
  );
}

function Status() {
  const threadId = useSelection((state) => state.threadId);
  const thread = useAppStore((state) => (threadId === null ? undefined : state.threads[threadId]));
  if (!thread) return null;
  const context = contextFraction(thread.context ?? null);
  return (
    <section className="flex flex-col gap-2 border-t px-2 py-3">
      <Label>Status</Label>
      <div className="flex flex-col gap-1.5 px-2">
        <div className="flex items-baseline text-xs">
          <span className="text-muted-foreground">Context</span>
          <span className="ms-auto tabular-nums text-subtle-foreground">
            {context === null ? "—" : `${formatPercent(context)} of ${formatTokens(thread.context?.size ?? 0)}`}
          </span>
        </div>
        <Meter value={context ?? 0} />
        <div className="flex items-baseline pt-1 text-xs">
          <span className="text-muted-foreground">Tokens</span>
          <span className="ms-auto tabular-nums text-subtle-foreground">{formatTokens(thread.tokens)}</span>
        </div>
        <div className="flex items-baseline text-xs">
          <span className="text-muted-foreground">Cost</span>
          <span className="ms-auto tabular-nums text-subtle-foreground">{formatCost(thread.costUsd) ?? "—"}</span>
        </div>
      </div>
    </section>
  );
}

export function ContextPanelBody() {
  const threadId = useSelection((state) => state.threadId);
  const plan = useAppStore((state) => (threadId === null ? undefined : state.details[threadId]?.state?.plan)) ?? [];

  return (
    <ScrollArea className="h-full min-h-0">
      <div className="flex flex-col">
        <Actions />
        {plan.length > 0 ? (
          <div className="border-t px-1 py-1">
            <PlanSection plan={plan} />
          </div>
        ) : null}
        <Status />
      </div>
    </ScrollArea>
  );
}
