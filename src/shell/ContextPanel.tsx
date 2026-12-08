import { ContextPanelBody } from "@/context/ContextPanelBody";

/** The context slot: the right sidebar for the selected session. */
export function ContextPanel() {
  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <h2 className="sr-only">Context</h2>
      <div className="min-h-0 flex-1">
        <ContextPanelBody />
      </div>
    </div>
  );
}
