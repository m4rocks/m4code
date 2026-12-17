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
    <pre className="scroll-thin my-2 overflow-auto rounded-lg bg-background p-2 text-xs">
      {lines.slice(first, line + 2).map((text, i) => {
        const n = first + i + 1;
        return (
          <span key={n} className={n === line ? "block bg-info/10 text-info" : "block text-muted-foreground"}>
            {n}  {text.slice(0, 500)}
          </span>
        );
      })}
    </pre>
  );
}
