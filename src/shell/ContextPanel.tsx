import { ContextPanelBody } from "@/context/ContextPanelBody";

/** The context slot: the right sidebar for the selected session. */
export function ContextPanel() {
  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <header className="flex h-9 shrink-0 items-center px-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">Context</h2>
      </header>
      <div className="min-h-0 flex-1">
        <ContextPanelBody />
      </div>
    </div>
  );
}
