import { useQueryClient } from "@tanstack/react-query";
import { Download, FileCode, Network, Pencil, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { ModelPicker } from "@/components/ModelPicker";
import { basename } from "@/editor/editor.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useBackSteps } from "@/lib/backEntries";
import { messageOf } from "@/lib/errors";
import type { ArchitectureJob } from "@/protocol/ArchitectureJob";
import type { Event } from "@/protocol/Event";
import { api } from "@/runtime/api";
import { subscribeHostEvents } from "@/runtime/boot";
import { useModelSetting } from "@/settings/useModelSetting";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";

import { ComponentGraph, linkKey } from "./ComponentGraph";
import { UNASSIGNED, fileCounts, hasChildren, indexMap, level, type LevelLink, type LevelNode } from "./components";
import type { ComponentMap } from "./map";
import { Crumbs, Inspector, Section, label, row, type Point } from "./parts";

/** Below this many files a component is read as a list; above it, opening it asks the model for sub-components. */
const SMALL = 12;

export function ComponentsView({ map, root, host, add, onOpenFile }: {
  map: ComponentMap;
  root: string;
  host: string | null;
  add: (point: Point) => ReactNode;
  /** Opens a file in the editor; none on a phone, where the editor is not beside the pane. */
  onOpenFile: ((path: string) => void) | null;
}) {
  const queryClient = useQueryClient();
  const model = useModelSetting("architecture_model", null);
  // Ids, not indices: a rescan renumbers components but keeps their ids.
  const [find, setFind] = useState("");
  const [scopeId, setScopeId] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [inspected, setInspected] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  // Components this pane has asked to break down on open; a failed or empty breakdown is not retried by opening it
  // again, only by "Break down again".
  const [asked, setAsked] = useState<ReadonlySet<string>>(() => new Set());
  const [job, setJob] = useState<ArchitectureJob | null>(map.job);
  // A start the host has not confirmed yet; until it has, a fresh scan cannot know about the job.
  const [requesting, setRequesting] = useState(false);
  const [seen, setSeen] = useState(map);
  if (seen !== map) {
    setSeen(map);
    // A fresh scan says what is running, so a missed event never leaves the spinner on.
    if (map.job) setJob(map.job);
    else if (job?.state === "running" && !requesting) setJob(null);
  }
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["architecture", host, root] });

  useEffect(() => subscribeHostEvents((method, params, from) => {
    if (method !== "event") return;
    const event = params as Event;
    // Two hosts can hold a checkout at the same path; only this pane's host speaks for its project.
    if (event.type !== "architecture" || event.project !== map.project || (from !== null && host !== null && from !== host)) return;
    setJob(event.job);
    if (event.job.state === "finished") void queryClient.invalidateQueries({ queryKey: ["architecture", host, root] });
  }), [map.project, queryClient, host, root]);

  const found = scopeId === null ? -1 : map.components.findIndex((c) => c.id === scopeId);
  const scope = found < 0 ? null : found;
  const index = useMemo(() => indexMap(map), [map]);
  const all = index.chains;
  const counts = useMemo(() => fileCounts(map, index), [map, index]);
  const view = useMemo(() => level(map, scope, index), [map, scope, index]);
  // Files no part claims are not a part: they are named under the map rather than drawn in it.
  const loose = view.nodes.find((node) => node.key === UNASSIGNED && !node.ghost);
  const drawn = useMemo(() => loose === undefined || view.nodes.length === 1 ? view : {
    nodes: view.nodes.filter((node) => node !== loose),
    links: view.links.filter((l) => l.from !== UNASSIGNED && l.to !== UNASSIGNED),
  }, [view, loose]);
  const inspect = useCallback((l: LevelLink | null) => setInspected(l && linkKey(l)), []);
  const files = useCallback((node: LevelNode) => node.ghost ? null : node.index === null ? node.files.length : (counts[node.index] ?? 0), [counts]);
  const opens = useCallback((node: LevelNode) => !node.ghost && node.index !== null && hasChildren(map, node.index), [map]);
  const running = job?.state === "running";
  const link = view.links.find((l) => linkKey(l) === inspected) ?? null;
  const nameOf = (key: string) => view.nodes.find((n) => n.key === key)?.name ?? key;
  const current = scope === null ? null : map.components[scope]!;
  const listed = view.nodes.find((n) => n.key === selectedKey && !n.ghost)
    ?? view.nodes.find((n) => !n.ghost && n.index === null && n.key !== UNASSIGNED);

  function go(id: string | null) {
    setScopeId(id);
    setSelectedKey(null);
    setInspected(null);
    setRenaming(null);
  }

  const narrow = useNarrow();
  const depth = scope === null ? 0 : all[scope]?.length ?? 0;
  useBackSteps(narrow ? depth + Number(!!link) + Number(renaming !== null) : 0, () => {
    if (renaming !== null) setRenaming(null);
    else if (link) setInspected(null);
    else go(current?.parent == null ? null : map.components[current.parent]!.id);
  });

  async function startMapping(component: string | null) {
    try {
      setJob({ state: "running", component });
      setRequesting(true);
      await api.mapArchitecture(root, component, host);
    } catch (error) {
      setJob({ state: "failed", component, message: messageOf(error) });
    } finally {
      setRequesting(false);
    }
  }

  function open(node: LevelNode) {
    setInspected(null);
    if (node.index === null) {
      // Unassigned files or a component's own files: list them, or leave for the top level if outside.
      if (node.ghost) go(null);
      else setSelectedKey(node.key);
      return;
    }
    const component = map.components[node.index]!;
    if (node.ghost) {
      // Show the outside component as a box on its own level.
      go(component.parent === null ? null : map.components[component.parent]!.id);
      return;
    }
    go(component.id);
    if (!component.explored && !asked.has(component.id) && !hasChildren(map, node.index) && (counts[node.index] ?? 0) > SMALL && model.picked && !running) {
      setAsked(new Set(asked).add(component.id));
      void startMapping(component.id);
    }
  }

  /** Whether the change went through; a failure is shown and leaves the form as it was. */
  const act = (work: Promise<unknown>): Promise<boolean> => work.then(
    () => {
      refresh();
      return true;
    },
    (error: unknown) => {
      toast.error(messageOf(error));
      return false;
    },
  );

  const picker = (
    <ModelPicker picker={model.picker} side="bottom" align="start" ariaLabel="Architecture model" className="min-w-40" />
  );
  const status = job?.state === "running" ? (
    <p role="status" className="text-xs text-muted-foreground">
      <RefreshCw size={12} className="mr-1 inline animate-spin" />
      {job.component ? `Breaking down ${map.components.find((c) => c.id === job.component)?.name ?? "the component"}…` : "Mapping the project's components…"}
    </p>
  ) : job?.state === "failed" ? (
    <p role="alert" className="text-xs text-destructive">Mapping failed: {job.message}</p>
  ) : null;

  if (map.components.length === 0) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-start gap-3 p-6">
        <Network size={20} className="text-muted-foreground" />
        <h3 className="text-sm font-semibold">Map this project into named components</h3>
        <p className="text-muted-foreground">
          A model reads an outline of the source (folders, definitions and import counts, not the code) and names the
          project's parts. The files each part owns and the arrows between parts are counted from the source.
        </p>
        {model.picked ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={running} onClick={() => void startMapping(null)}>Map components</Button>
            {picker}
          </div>
        ) : (
          <>
            <p className="text-muted-foreground">Choose the model that does this. A mid-size model is enough.</p>
            {picker}
          </>
        )}
        {status}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 scroll-thumb">
      <div className="flex flex-wrap items-center gap-2">
        <Crumbs name="Component path" root={root} className="min-w-0 flex-1" onGo={go}
          steps={(scope === null ? [] : all[scope] ?? []).map((index) => map.components[index]!).map(({ id, name }) => ({ key: id, label: name }))} />
        <Input type="search" value={find} onChange={(event) => setFind(event.target.value)} aria-label="Find a component" placeholder="Find a component"
          className="h-8 w-40 border-transparent bg-inset text-2sm shadow-none md:text-2sm" />
        <Button variant="ghost" size="compact" disabled={running || !model.picked} title={model.picked ? undefined : "Choose an architecture model first"}
          onClick={() => void startMapping(current?.id ?? null)}>
          <RefreshCw className={running ? "animate-spin" : ""} />{current ? "Break down again" : "Map again"}
        </Button>
        <Button variant="ghost" size="compact" onClick={() => void api.exportArchitecture(root, host)
          .then(({ path }) => toast.success(`Wrote ${path}`))
          .catch((error: unknown) => toast.error(messageOf(error)))}>
          <Download />Export
        </Button>
      </div>
      {status}
      {current && (
        <div className="flex items-start gap-2">
          {renaming !== null ? (
            <form className="flex flex-1 items-center gap-1" onSubmit={(e) => {
              e.preventDefault();
              void act(api.renameComponent(root, current.id, renaming, host)).then((done) => done && setRenaming(null));
            }}>
              <Input autoFocus aria-label="Component name" value={renaming} onChange={(e) => setRenaming(e.target.value)} />
              <Button type="submit" size="sm">Save</Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Cancel" onClick={() => setRenaming(null)}><X /></Button>
            </form>
          ) : (
            <div className="min-w-0 flex-1">
              <h3 className="flex items-center gap-1 text-sm font-semibold">
                {current.name}
                {current.pinned && <span className="rounded-full bg-muted px-1.5 text-2xs font-normal text-muted-foreground">named by you</span>}
                <Button variant="ghost" size="icon-xs" aria-label="Rename component" onClick={() => setRenaming(current.name)}><Pencil /></Button>
              </h3>
              <p className="text-muted-foreground">{current.purpose}</p>
            </div>
          )}
        </div>
      )}
      {view.nodes.length > 0 && (
        <ComponentGraph level={drawn} files={files} opens={opens} selected={inspected} find={find.trim()}
          onOpen={open} onInspect={inspect} />
      )}
      {loose !== undefined && drawn !== view && (
        <Button variant="ghost" size="compact" className="self-start text-muted-foreground" onClick={() => open(loose)}>
          {loose.files.length} {loose.files.length === 1 ? "file belongs" : "files belong"} to no component
        </Button>
      )}
      {link && (
        <Inspector key={linkKey(link)} edges={link.imports} root={root} host={host} add={add}
          title={<span className="font-medium">{nameOf(link.from)} → {nameOf(link.to)} · {link.imports.length} {link.imports.length === 1 ? "import" : "imports"}</span>}
          closeLabel="Close imports" onClose={() => setInspected(null)} />
      )}
      {listed && listed.files.length > 0 && (
        <div className="rounded-xl border p-3">
          <h4 className={label}>{listed.name} · {listed.files.length} files</h4>
          <Section key={listed.key} items={listed.files} render={(path) => (
            <div key={path} className="flex items-center gap-1">
              {onOpenFile ? (
                <button className={row + " min-w-0 flex-1"} onClick={() => onOpenFile(path)} title={path}>
                  <FileCode size={14} /><span className="truncate">{path}</span>
                </button>
              ) : <span className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5"><FileCode size={14} /><span className="truncate">{path}</span></span>}
              <Select value="" onValueChange={(id) => void act(api.moveToComponent(root, path, id, host))}>
                <SelectTrigger size="sm" aria-label={"Move " + basename(path) + " to a component"} className="w-28 text-2sm">
                  <SelectValue placeholder="Move to…" />
                </SelectTrigger>
                <SelectContent>
                  {map.components.map((c, i) => (
                    <SelectItem key={c.id} value={c.id} className="text-xs">
                      {"  ".repeat((all[i]?.length ?? 1) - 1)}{c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {add({ path })}
            </div>
          )} />
        </div>
      )}
    </div>
  );
}
