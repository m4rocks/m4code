import { MultiFileDiff } from "@pierre/diffs/react";
import { FileText } from "lucide-react";
import { useMemo } from "react";

import { useThemeMode } from "@/hooks/useThemeMode";
import { sameEndings } from "@/lib/lineEndings";

const DIFF_THEME = { dark: "pierre-dark", light: "pierre-light" } as const;

/**
 * One file's change, from the before and after text a tool call carried. It sits in the same frame as a code block
 * — a 6px radius, the panel's border, a label row in the card above — so a diff reads as one more piece of output.
 * Pierre renders both palettes; `themeType` follows the app's theme so the block does not glow white on a dark window.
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
  const { oldFile, newFile } = useMemo(() => {
    const [old, now] = sameEndings<string | null>(before, after);
    return {
      oldFile: { name: path, contents: old ?? "" },
      newFile: { name: path, contents: now ?? "" },
    };
  }, [path, before, after]);
  const options = useMemo(
    () => ({
      diffStyle: "unified" as const,
      disableFileHeader: true,
      overflow: "wrap" as const,
      theme: DIFF_THEME,
      themeType: mode,
    }),
    [mode],
  );
  return (
    <div className="my-0.5 flex flex-col overflow-hidden rounded-md bg-card">
      <div className="flex items-center gap-1.5 bg-card-header px-2.5 py-1">
        <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-mono text-2sm text-muted-foreground">{path}</span>
      </div>
      <MultiFileDiff
        oldFile={oldFile}
        newFile={newFile}
        disableWorkerPool
        options={options}
      />
    </div>
  );
}
