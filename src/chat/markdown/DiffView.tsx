import { MultiFileDiff } from "@pierre/diffs/react";
import { FileText } from "lucide-react";

import { useThemeMode } from "@/hooks/useThemeMode";
import { sameEndings } from "@/lib/lineEndings";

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
  const [old, now] = sameEndings<string | null>(before, after);
  return (
    <div className="my-[2px] flex flex-col overflow-hidden rounded-[8px] bg-card">
      <div className="flex items-center gap-[6px] bg-card-header px-[9px] py-[4px]">
        <FileText className="size-[12px] shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-mono text-[12.5px] text-muted-foreground">{path}</span>
      </div>
      <MultiFileDiff
        oldFile={{ name: path, contents: old ?? "" }}
        newFile={{ name: path, contents: now ?? "" }}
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
