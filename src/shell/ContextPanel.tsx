import { useAppStore } from "@/runtime/store";

/**
 * The context slot. A placeholder: plan, usage and the thread's files arrive with the right-sidebar work.
 */
export function ContextPanel() {
  const threadCount = useAppStore((state) => Object.keys(state.threads).length);

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <header className="flex h-9 shrink-0 items-center px-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">Context</h2>
      </header>
      <div className="flex-1 overflow-hidden px-3 pb-3 text-xs text-subtle-foreground">
        {threadCount === 0 ? "Nothing open yet." : `${threadCount} session${threadCount === 1 ? "" : "s"} known.`}
      </div>
    </div>
  );
}
