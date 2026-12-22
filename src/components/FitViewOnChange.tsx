import { useReactFlow, type FitViewOptions } from "@xyflow/react";
import { useEffect } from "react";

/** Inside a `ReactFlow`: fit the view again whenever `signature` (the layout, serialised) changes. */
export function FitViewOnChange({ signature, padding, maxZoom }: { signature: string; padding: FitViewOptions["padding"]; maxZoom: number }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      void fitView({ padding, duration: 220, maxZoom });
    });
    return () => window.cancelAnimationFrame(id);
  }, [fitView, signature, padding, maxZoom]);
  return null;
}
