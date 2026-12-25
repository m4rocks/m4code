import { lazy, Suspense } from "react";

const ContextPanelBody = lazy(() => import("@/context/ContextPanelBody").then((m) => ({ default: m.ContextPanelBody })));

/** The context slot: the right sidebar for the selected session. */
export function ContextPanel() {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <h2 className="sr-only">Context</h2>
      <div className="min-h-0 flex-1">
        <Suspense fallback={null}>
          <ContextPanelBody />
        </Suspense>
      </div>
    </div>
  );
}
