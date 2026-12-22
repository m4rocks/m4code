import { Kbd } from "@/ui/kbd";

/** How many lines a closed block shows before it folds. */
const FOLDED_LINES = 6;

/**
 * The old app's `code_block`: monospace on the window's own darker surface, a label row in the card above it, and,
 * when it is longer than six lines, a footer that says how many are folded away. `full` (Ctrl+O) shows everything.
 */
export function CodeBlock({
  label,
  lines,
  hidden = 0,
}: {
  label?: string | null;
  lines: string[];
  hidden?: number;
}) {
  return (
    <div className="flex flex-col overflow-hidden rounded-[8px] bg-card font-mono text-[13px]">
      {label ? (
        <div className="bg-card-header px-[9px] py-[4px] text-[12.5px] text-muted-foreground">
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
          <div className="flex items-center gap-[5px] pt-[2px] text-[12.5px] text-subtle-foreground">
            <span>{`… ${hidden} more lines`}</span>
            <Kbd className="h-[15px] min-w-[15px] text-[12px]">Ctrl+O</Kbd>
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
): { label: string | null; lines: string[]; hidden: number } {
  const all = text.replace(/\n+$/, "").split("\n");
  const hidden = all.length - FOLDED_LINES;
  if (full || hidden <= 0) return { label, lines: all, hidden: 0 };
  if (label === null) return { label, lines: all.slice(0, FOLDED_LINES), hidden };
  return { label: `${label} from line ${hidden + 1}`, lines: all.slice(hidden), hidden };
}
