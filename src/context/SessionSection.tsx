import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";

import { formatDateTime, formatRelative, pathTail } from "./format.logic";
import { PanelSection } from "./PanelSection";
import { MetaRow } from "./parts";
import {
  childThreads,
  defaultHandoffTarget,
  handoffTarget,
  LIMIT_KINDS,
  limitKind,
  limitKindHint,
  limitKindLabel,
  toPolicy,
  type LimitKind,
} from "./session.logic";
import { useNow } from "./useNow";

/**
 * The session itself: what happens when a usage window runs out, where its worktree is, when it started, and the
 * sessions it belongs to. Clicking a parent or child opens it.
 */

/** The model row reads `Default` until a model is picked; the host then picks the harness's own. */
const DEFAULT_MODEL = "default";

function setPolicy(threadId: string, policy: LimitPolicy | null): void {
  if (policy === null) return;
  api.setThreadLimitPolicy(threadId, policy).catch((cause: unknown) => {
    toast.error("Cannot change the limit policy", {
      description: cause instanceof Error ? cause.message : String(cause),
    });
  });
}

function LinkRow({ kind, thread }: { kind: string; thread: ThreadSummary }) {
  return (
    <div className="flex items-baseline gap-2 px-1 py-0.5 text-xs">
      <span className="shrink-0 text-subtle-foreground">{kind}</span>
      <button
        type="button"
        title={thread.title}
        onClick={() => useSelection.getState().select(thread.id)}
        className="ml-auto min-w-0 truncate rounded text-right text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-[2px] focus-visible:ring-ring/50"
      >
        {thread.title}
      </button>
    </div>
  );
}

export function SessionSection({ thread }: { thread: ThreadSummary }) {
  const now = useNow();
  const harnesses = useAppStore((state) => state.harnesses);
  const threads = useAppStore((state) => state.threads);
  const kind = limitKind(thread.limitPolicy);
  const target = handoffTarget(thread.limitPolicy);
  const chosen = target ?? defaultHandoffTarget(harnesses);
  const models = harnesses.find((info) => info.harness === chosen?.harness)?.models ?? [];
  const parent = thread.parentId === null ? undefined : threads[thread.parentId];
  const children = childThreads(threads, thread.id);

  const changeKind = (next: LimitKind) =>
    setPolicy(thread.id, toPolicy(next, target ?? defaultHandoffTarget(harnesses)));

  const changeHarness = (harness: string) => {
    // Model ids belong to one harness, so a hand off starts the new harness on its own default.
    setPolicy(thread.id, toPolicy("handoff", { harness: harness as Harness, model: null }));
  };

  const changeModel = (model: string) => {
    if (chosen === null) return;
    setPolicy(thread.id, toPolicy("handoff", { harness: chosen.harness, model: model === DEFAULT_MODEL ? null : model }));
  };

  return (
    <PanelSection title="Session">
      <div className="flex flex-col gap-1 px-1">
        <Select value={kind} onValueChange={(next) => changeKind(next as LimitKind)}>
          <SelectTrigger size="sm" className="h-6 w-full text-xs" aria-label="When a usage limit runs out">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {LIMIT_KINDS.map((option) => (
              <SelectItem key={option} value={option}>
                {limitKindLabel(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[10px] leading-4 text-subtle-foreground">{limitKindHint(kind)}</p>
        {kind === "handoff" && chosen !== null && (
          <div className="flex items-center gap-1">
            <Select value={chosen.harness} onValueChange={changeHarness}>
              <SelectTrigger size="sm" className="h-6 min-w-0 flex-1 text-xs" aria-label="Harness to hand off to">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {harnesses.map((info) => (
                  <SelectItem key={info.harness} value={info.harness} disabled={!info.enabled}>
                    {info.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={target?.model ?? DEFAULT_MODEL} onValueChange={changeModel}>
              <SelectTrigger size="sm" className="h-6 min-w-0 flex-1 text-xs" aria-label="Model to hand off to">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_MODEL}>Default model</SelectItem>
                {models.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {model.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      <div className="mt-1 flex flex-col">
        <MetaRow label="Created" title={formatDateTime(thread.createdAt)}>
          {formatRelative(thread.createdAt, now)}
        </MetaRow>
        {thread.worktree !== null && (
          <MetaRow label="Worktree" title={thread.worktree}>
            {pathTail(thread.worktree)}
          </MetaRow>
        )}
        {parent !== undefined && <LinkRow kind="Parent" thread={parent} />}
        {children.map((child) => (
          <LinkRow key={child.id} kind="Child" thread={child} />
        ))}
      </div>
    </PanelSection>
  );
}
