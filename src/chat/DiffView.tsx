import { MultiFileDiff } from "@pierre/diffs/react";
import { FilePlus2 } from "lucide-react";

import { useThemeMode } from "./useThemeMode";

/**
 * One file's change, from the before and after text a tool call carried. Pierre's diff renders both palettes;
 * `themeType` follows the app's theme so the block does not glow white on a dark window.
 */
export function DiffView({
  path,
  before,
  after,
}: {
  path: string;
  before: string | null;
  after: string;
}) {
  const mode = useThemeMode();
  return (
    <div className="my-1 overflow-hidden rounded-md border border-border/70">
      <div className="flex items-center gap-1.5 border-b border-border/50 bg-muted/60 px-2 py-1">
        <FilePlus2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-mono text-xs text-muted-foreground">{path}</span>
      </div>
      <MultiFileDiff
        oldFile={{ name: path, contents: before ?? "" }}
        newFile={{ name: path, contents: after }}
        disableWorkerPool
        options={{
          diffStyle: "unified",
          disableFileHeader: true,
          overflow: "wrap",
          theme: { dark: "pierre-dark", light: "pierre-light" },
          themeType: mode,
        }}
      />
    </div>
  );
}
