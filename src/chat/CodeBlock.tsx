import { cn } from "@/lib/utils";

import { Kbd } from "@/ui/kbd";

/** How many lines a closed block shows before it folds. */
export const FOLDED_LINES = 6;

/**
 * The old app's `code_block`: monospace on the window's own darker surface, a label row in the card above it, and,
 * when it is longer than six lines, a footer that says how many are folded away. `full` (Ctrl+O) shows everything.
 */
export function CodeBlock({
  label,
  lines,
  hidden = 0,
  className,
}: {
  label?: string | null;
  lines: string[];
  hidden?: number;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-[6px] border border-panel-border bg-window font-mono text-[13px]",
        className,
      )}
    >
      {label ? (
        <div className="border-b border-border bg-card px-[9px] py-[4px] text-[12px] text-muted-foreground">
          {label}
        </div>
      ) : null}
      <div className="flex flex-col gap-[1px] px-[9px] py-[6px] text-muted-foreground">
        {lines.map((line, index) => (
          <div key={index} className="overflow-hidden text-ellipsis whitespace-pre">
            {line.length === 0 ? "\u00a0" : line}
          </div>
        ))}
        {hidden > 0 ? (
          <div className="flex items-center gap-[5px] pt-[2px] text-[12px] text-subtle-foreground">
            <span>{`… ${hidden} more lines`}</span>
            <Kbd className="h-[15px] min-w-[15px] text-[11px]">Ctrl+O</Kbd>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The lines one output field shows. A labelled field (`stdout`, `stderr`, …) shows the tail — the end is what a
 * reader wants — and says which line it starts at; an unlabelled command block shows the head. Ctrl+O shows all.
 */
export function outputBlock(
  label: string | null,
  text: string,
  full: boolean,
  folded = FOLDED_LINES,
): { label: string | null; lines: string[]; hidden: number } {
  const all = text.replace(/\n+$/, "").split("\n");
  if (full || all.length <= folded) return { label, lines: all, hidden: 0 };
  const start = label === null ? 0 : all.length - folded;
  const lines = all.slice(start, start + folded);
  const title =
    start > 0 ? `${label ?? "Output"} from line ${start + 1}` : label;
  return { label: title, lines, hidden: all.length - folded };
}
