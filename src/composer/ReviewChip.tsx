import { FileDiff } from "lucide-react";

import { useEditor } from "@/editor/editorStore";
import { cn } from "@/lib/utils";
import { useShellLayout } from "@/shell/layout";

/**
 * "Review changes", as the old app's composer carried it: the folder's working-tree diff in the editor beside the
 * conversation, in the old app's dark green with a green outline.
 */
export function ReviewChip({ cwd }: { cwd: string | null }) {
  const expanded = useShellLayout((state) => state.expanded);
  const hasDiff = useEditor((state) => state.tabs.some((tab) => tab.kind === "diff"));
  const active = expanded === "editor" && hasDiff;

  return (
    <button
      type="button"
      disabled={cwd === null}
      onClick={() => {
        if (cwd === null) return;
        useEditor.getState().open({ kind: "diff", cwd });
        if (useShellLayout.getState().expanded !== "editor") useShellLayout.getState().toggleExpanded("editor");
      }}
      title="Show this folder's changes in the editor"
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium outline-none transition-colors",
        "border-success/40 bg-success/15 text-success hover:bg-success/25",
        "focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
        active && "bg-success/25",
      )}
    >
      <FileDiff aria-hidden className="size-3.5" />
      Review changes
    </button>
  );
}
