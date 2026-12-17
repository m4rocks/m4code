import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown, ArrowLeft, ArrowUp, ChevronRight, CodeXml, FileCode, Folder, Maximize2, Network, Plus, RefreshCw, X,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { openFile } from "@/chat/actions";
import { useComposerDraft } from "@/composer/composerDraft";
import { basename, joinPath } from "@/editor/editor.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { SplitPaneFrame, SplitPaneHeader } from "@/shell/SplitPane";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";

import { DependencyGraph } from "./DependencyGraph";
import { SourceLine } from "./SourceLine";
import { connections, contents, expand, ranked, search, startingScope, trace, type Connection } from "./map";

export default function ArchitecturePane() {
  const id = useSelection((s) => s.threadId);
  const root = useAppStore((s) => id && s.threads[id]?.cwd);
  const host = useAppStore((s) => (id && s.threadHosts[id]) || s.primaryHostId);
  if (!id || !root) {
    return <SplitPaneFrame header={<SplitPaneHeader title="Architecture" />}><p className="p-4">Select a session to explore its project.</p></SplitPaneFrame>;
  }
  return <Explorer key={JSON.stringify([id, host, root])} id={id} root={root} host={host} />;
}

type Point = { path: string; line?: number };
const row = "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent";
const label = "flex items-center gap-2 text-xs font-medium text-muted-foreground";

function Explorer({ id, root, host }: { id: string; root: string; host: string | null }) {
  const [full, setFull] = useState(false);
  const [trail, setTrail] = useState<{ path: string; query: string }[]>([]);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Point[]>([]);
  const [detail, setDetail] = useState<{ path: string; incoming: boolean } | null>(null);
  const narrow = useNarrow();
  const activity = useAppStore((s) => s.threads[id]?.lastActivity ?? 0);
  const scan = useQuery({
    queryKey: ["architecture", host, root],
    queryFn: () => api.architecture(root, host).then(expand),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const map = scan.data;
  const start = useMemo(() => map && startingScope(map), [map]);
  const scope = trail.at(-1)?.path ?? start ?? "";
  const folder = !scope || scope.endsWith("/");
  const graph = useMemo(() => map && connections(map, scope), [map, scope]);
  const hits = useMemo(() => query.trim() && map ? search(map, query) : null, [map, query]);
  const children = useMemo(() => map && folder ? contents(map, scope) : [], [map, scope, folder]);
  const symbols = useMemo(() => map?.symbols.filter((s) => s.path === scope) ?? [], [map, scope]);
  const route = useMemo(() => {
    const [a, b] = picked;
    if (!map || picked.length !== 2 || !a || !b || a.path === b.path || !map.files.includes(a.path) || !map.files.includes(b.path)) return null;
    const forward = trace(map, a.path, b.path);
    return forward.length ? forward : trace(map, b.path, a.path);
  }, [map, picked]);

  function visit(path: string) {
    setQuery("");
    setDetail(null);
    if (path !== scope) setTrail((old) => path === "" ? [{ path, query }] : [...old, { path, query }]);
  }

  function select(point: Point) {
    setPicked((old) => old.some((p) => p.path === point.path && p.line === point.line)
      ? old.filter((p) => p.path !== point.path || p.line !== point.line)
      : [...old, point]);
  }

  function add(point: Point) {
    const active = picked.some((p) => p.path === point.path && p.line === point.line);
    const title = (active ? "Remove " : "Select ") + point.path + (point.line ? ":" + point.line : "");
    return (
      <Button variant={active ? "secondary" : "ghost"} size="icon-xs" title={title} aria-label={title}
        aria-pressed={active} onClick={() => select(point)}>
        {active ? <X /> : <Plus />}
      </Button>
    );
  }

  function attach(explain: boolean) {
    const draft = useComposerDraft.getState();
    if (explain) draft.insert(id, { kind: "text", text: "Trace how this works in the current source. Cite the relevant code and flag any uncertain links." });
    for (const point of picked) draft.insert(id, { kind: "file", ...point });
    setPicked([]);
    setFull(false);
    useShellLayout.getState().closeSplit();
  }

  const body = (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col text-[13px]">
      <div className="flex items-center gap-1 border-b p-2">
        <Button size="icon-sm" variant="ghost" aria-label="Back" disabled={!scope && !query && !detail}
          onClick={() => {
            if (query) setQuery("");
            else if (detail) setDetail(null);
            else {
              setQuery(trail.at(-1)?.query ?? "");
              setTrail(trail.length ? trail.slice(0, -1) : [{ path: "", query: "" }]);
            }
          }}><ArrowLeft /></Button>
        <Input aria-label="Search files and definitions" placeholder="Find a file or definition…" value={query}
          onChange={(e) => setQuery(e.target.value)} />
        {query && <Button variant="ghost" size="icon-sm" aria-label="Clear search" onClick={() => setQuery("")}><X /></Button>}
        <Button variant="ghost" size="icon-sm" title="Rescan saved files" aria-label="Rescan saved files" disabled={scan.isFetching}
          onClick={() => {
            void scan.refetch().then(({ data, isSuccess }) => {
              if (!isSuccess || !data) return;
              const exists = (path: string) => data.files.some((f) => f === path || f.startsWith(path.endsWith("/") ? path : path + "/"));
              setPicked((old) => old.filter((p) => !p.line && exists(p.path)));
              setDetail(null);
              setTrail((old) => old.filter(({ path }) => !path || exists(path)));
            });
          }}><RefreshCw className={scan.isFetching ? "animate-spin" : ""} /></Button>
      </div>
      <div key={hits ? "search" : scope} className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
        {scan.isFetching ? <p role="status">Mapping saved source files…</p> : scan.isError ? (
          <p role="alert">Could not scan this project. {scan.error.message}</p>
        ) : !map || !graph || !map.files.length ? <p>No supported source files found in this folder.</p> : hits ? (
          <Section title={hits.length + " matches"} items={hits} render={(hit) => (
            <div className="flex items-center" key={hit.path + ":" + hit.line}>
              <button className={row + " flex-1"} onClick={() => visit(hit.path)}>
                <span className="min-w-0 truncate">{hit.name}
                  {hit.line && <span className="block truncate text-xs text-muted-foreground">{hit.path}:{hit.line}</span>}
                </span>
              </button>
              {add({ path: hit.path, line: hit.line ?? undefined })}
            </div>
          )} />
        ) : (
          <>
            <button onClick={() => visit("")} className={label + " mb-3 hover:text-foreground"}>
              <Network size={14} />{basename(root)}<ChevronRight size={12} />{map.files.length} files
            </button>
            <DependencyGraph scope={scope} graph={graph} visit={visit} inspect={(path, incoming) => setDetail({ path, incoming })} />
            {detail && (
              <div className="mb-3 rounded-xl border border-info/50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{detail.incoming ? "Imported by" : "Imports"} {detail.path}</span>
                  <Button size="icon-xs" variant="ghost" aria-label="Close references" onClick={() => setDetail(null)}><X /></Button>
                </div>
                <Evidence key={detail.path + String(detail.incoming)} expanded root={root} host={host}
                  edges={(detail.incoming ? graph.incoming : graph.outgoing).get(detail.path) ?? []} add={add} />
              </div>
            )}
            <div className="rounded-xl border bg-background/60 p-3">
              <div className="flex items-center gap-2">
                {folder ? <Folder size={18} /> : <FileCode size={18} />}
                <h3 className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">{scope || "Project overview"}</h3>
                {scope && add({ path: scope.replace(/\/$/, "") })}
                {!folder && !narrow && <Button variant="secondary" size="xs" onClick={() => openFile(joinPath(root, scope))}>Open file</Button>}
              </div>
              {folder ? (
                <div className="ml-2 mt-2 border-l pl-3">
                  <Section items={children} render={([path, count]) => (
                    <button className={row + " relative w-full before:absolute before:-left-3 before:w-3 before:border-t"} key={path} onClick={() => visit(path)}>
                      {path.endsWith("/") ? <Folder size={15} /> : <FileCode size={15} />}
                      <span className="min-w-0 flex-1 truncate">{path.slice(scope.length).replace(/\/$/, "")}</span>
                      <span className={label}>{path.endsWith("/") && count}<ChevronRight size={13} /></span>
                    </button>
                  )} />
                </div>
              ) : (
                <Section title={symbols.length + " possible definitions"} items={symbols} render={(s) => (
                  <div key={s.line} className="flex items-start gap-2 py-1">
                    <Excerpt root={root} host={host} path={scope} line={s.line} match={s.name}
                      title={<><code>{s.kind} {s.name}</code> · L{s.line}</>} />
                    {add({ path: scope, line: s.line })}
                  </div>
                )} />
              )}
            </div>
            {scope && (
              <div className={full ? "grid grid-cols-2 gap-6 max-md:grid-cols-1" : ""}>
                {([["Imports", graph.outgoing], ["Imported by", graph.incoming]] as const).map(([title, groups]) => (
                  <Section key={title} title={<>{groups === graph.incoming ? <ArrowUp size={14} /> : <ArrowDown size={14} />}{title} · {groups.size}</>} items={ranked(groups)} render={([path, edges]) => (
                    <div className="border-b py-1" key={path}>
                      <button className={row + " w-full"} onClick={() => visit(path)}>
                        <CodeXml size={15} /><span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{path}</span><ChevronRight size={14} />
                      </button>
                      <Evidence edges={edges} root={root} host={host} add={add} />
                    </div>
                  )} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
      {picked.length > 0 && !scan.isFetching && !scan.isError && (
        <div className="border-t p-3">
          {route && (route.length ? (
            <details className="mb-2 max-h-36 overflow-auto text-xs">
              <summary className="cursor-pointer">Import path · {route.length} {route.length === 1 ? "step" : "steps"}</summary>
              {route.map((edge) => (
                <div key={edge.from} className="py-1 [overflow-wrap:anywhere]">
                  {edge.from}:{edge.line} → {edge.to}
                </div>
              ))}
              <Button variant="secondary" size="xs" disabled={route.length > 30} onClick={() => {
                const steps = route.map((edge) => ({ path: edge.from, line: edge.line }));
                setPicked([...steps, ...picked.filter((p) => !steps.some((s) => s.path === p.path && (!p.line || s.line === p.line)))]);
              }}>Select path</Button>
            </details>
          ) : <p className="mb-2 text-xs text-muted-foreground">No import path found in this scan.</p>)}
          <div className="mb-2 flex max-h-24 flex-wrap gap-1 overflow-y-auto">
            {picked.map((p) => <Button key={JSON.stringify(p)} title={p.path} variant="secondary" size="xs" className="max-w-full"
              onClick={() => select(p)}><span className="truncate">{basename(p.path)}{p.line && ":" + p.line}</span><X /></Button>)}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => attach(true)}>Ask how it works</Button>
            <Button size="sm" onClick={() => attach(false)}>Add to message ({picked.length})</Button>
          </div>
        </div>
      )}
      {map && <div className="border-t px-4 py-2 text-xs text-muted-foreground">
        {activity > scan.dataUpdatedAt && <span className="text-warning">New session activity since scan. </span>}
        {map.truncated ? "Scan limit reached" : "Snapshot"} · {new Date(scan.dataUpdatedAt).toLocaleTimeString()}
        {map.skipped > 0 && ` · ${map.skipped} unreadable or oversized`} · Imports inferred from source lines. Rescan after edits.
      </div>}
    </div>
  );

  return (
    <SplitPaneFrame header={<SplitPaneHeader icon={<Network size={15} />} title="Architecture" actions={
      <Button variant="ghost" size="icon-xs" aria-label="Expand architecture" onClick={() => setFull(true)}><Maximize2 /></Button>
    } />}>
      {full ? (
        <Dialog open onOpenChange={setFull}>
          <DialogContent mobileDrawer={false} aria-describedby={undefined} className="flex h-[94dvh] flex-col gap-2 p-3 sm:max-w-[94vw]">
            <DialogTitle>Architecture</DialogTitle>
            {body}
          </DialogContent>
        </Dialog>
      ) : body}
    </SplitPaneFrame>
  );
}

function Section<T>({ title, items, render }: { title?: ReactNode; items: T[]; render: (item: T) => ReactNode }) {
  const [limit, setLimit] = useState(8);
  return (
    <div className="min-w-0">
      {title && <h4 className={label + " mb-2 mt-4"}>{title}</h4>}
      {items.slice(0, limit).map(render)}
      {items.length > limit && <Button variant="ghost" size="xs" onClick={() => setLimit(limit + 20)}>Show more ({items.length - limit})</Button>}
    </div>
  );
}

function Excerpt({ title, ...source }: React.ComponentProps<typeof SourceLine> & { title: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0 flex-1" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-1 [overflow-wrap:anywhere]">{title}</summary>
      {open && <SourceLine {...source} />}
    </details>
  );
}

function Evidence({ edges, root, host, add, expanded }: {
  expanded?: boolean;
  edges: Connection[];
  root: string;
  host: string | null;
  add: (point: Point) => ReactNode;
}) {
  return (
    <details open={expanded} className="px-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer py-1">{edges.length} source {edges.length === 1 ? "line" : "lines"}</summary>
      <Section items={edges} render={(edge) => (
        <div className="flex items-start gap-1" key={edge.from + ":" + edge.line}>
          <Excerpt root={root} host={host} path={edge.from} line={edge.line} match={edge.specifier}
            title={<>{edge.from}:{edge.line}<code className="block text-foreground">{edge.specifier} → {edge.to}</code></>} />
          {add({ path: edge.from, line: edge.line })}
        </div>
      )} />
    </details>
  );
}
