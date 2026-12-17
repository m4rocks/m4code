import { ArrowDown, FileCode, Folder } from "lucide-react";

import { basename } from "@/editor/editor.logic";

import { ranked, type connections } from "./map";

type Graph = ReturnType<typeof connections>;

export function DependencyGraph({ scope, graph, visit, inspect }: {
  scope: string;
  graph: Graph;
  visit: (path: string) => void;
  inspect: (path: string, incoming: boolean) => void;
}) {
  if (!graph.incoming.size && !graph.outgoing.size) return null;

  function branch(incoming: boolean) {
    const groups = ranked(incoming ? graph.incoming : graph.outgoing);
    if (!groups.length) return null;
    const visible = groups.slice(0, 3);
    return (
      <div className={incoming ? "flex flex-col" : "flex flex-col-reverse"}>
        <div className="my-2 flex items-center justify-center gap-1 text-xs text-muted-foreground">
          <ArrowDown size={12} />{incoming ? "Imported by" : "Imports"} · {visible.length} of {groups.length}
        </div>
        <div className="flex">
          {visible.map(([path, edges]) => (
            <div className="flex min-w-0 flex-1 justify-center px-0.5" key={path}>
              <div className="flex min-w-0 items-center rounded-lg border bg-card shadow-sm">
                <button title={path} className="min-w-0 truncate rounded-l-lg px-2 py-2 hover:bg-accent"
                  onClick={() => visit(path)}>{basename(path.replace(/\/$/, ""))}</button>
                <button className="rounded-r-lg border-l px-2 py-2 tabular-nums text-info hover:bg-accent"
                  title={`Inspect ${edges.length} references · ${path}`}
                  aria-label={`Inspect ${incoming ? "imports from" : "imports of"} ${path}`}
                  onClick={() => inspect(path, incoming)}>{edges.length}</button>
              </div>
            </div>
          ))}
        </div>
        <svg aria-hidden className={incoming ? "h-8 w-full" : "h-8 w-full rotate-180"} viewBox="0 0 300 32" preserveAspectRatio="none">
          {visible.map(([path], index) => {
            const x = 300 * (index + 0.5) / visible.length;
            return <path key={path} d={`M${x} 0 C${x} 21 150 11 150 32`} fill="none" stroke="var(--info)" strokeOpacity=".65" vectorEffect="non-scaling-stroke" />;
          })}
        </svg>
      </div>
    );
  }

  return (
    <div className="mb-3 rounded-xl border bg-background/50 px-1 py-3 text-xs">
      {branch(true)}
      <div className="mx-auto flex w-fit max-w-full items-center gap-2 rounded-lg border border-info/50 bg-info/10 px-4 py-2 text-sm font-medium">
        {scope.endsWith("/") ? <Folder size={16} /> : <FileCode size={16} />}
        <span className="break-all">{scope}</span>
      </div>
      {branch(false)}
    </div>
  );
}
