import { useQuery } from "@tanstack/react-query";

import { joinPath } from "@/editor/editor.logic";
import { api } from "@/runtime/api";

/** Fetch saved code only when requested. An older line number can drift after edits. */
export function SourceLine({ root, host, path, line, match }: {
  root: string;
  host: string | null;
  path: string;
  line: number;
  match: string;
}) {
  const file = useQuery({
    queryKey: ["architecture-source", host, root, path],
    queryFn: () => api.readFile(joinPath(root, path), host),
    retry: false,
    gcTime: 0,
  });
  if (file.isPending) return <p role="status">Reading source…</p>;
  const lines = file.data?.text?.split(/\r?\n/);
  if (!lines || !lines[line - 1]?.includes(match)) {
    return <p role="alert">Source unavailable or changed. Rescan to update this reference.</p>;
  }
  const first = Math.max(0, line - 3);
  return (
    <pre className="my-2 rounded-lg bg-background p-2 text-xs">
      {lines.slice(first, line + 2).map((text, i) => {
        const n = first + i + 1;
        // Wrap rather than scroll sideways: on a phone the line would otherwise be cut off.
        return (
          <span key={n} className={"grid grid-cols-[4ch_1fr] gap-2 " + (n === line ? "bg-info/10 text-info" : "text-muted-foreground")}>
            <span className="select-none text-right opacity-60">{n}</span>
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text.slice(0, 500) || " "}</span>
          </span>
        );
      })}
    </pre>
  );
}
