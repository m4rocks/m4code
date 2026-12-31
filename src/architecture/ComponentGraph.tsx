import dagre from "@dagrejs/dagre";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMemo, useState, useSyncExternalStore } from "react";

import { FitViewOnChange } from "@/components/FitViewOnChange";
import { cn } from "@/lib/utils";

import type { Level, LevelLink, LevelNode } from "./components";

// Large type on small boxes: a whole project has to fit the pane, so the graph is mostly read zoomed out.
const WIDTH = 216;
const HEIGHT = 68;
/** How far a name wraps before it is ellipsized; past this the box would dwarf the graph. */
const MAX_LINES = 3;
/** The box's own classes, shared with the measuring probe so a style change moves both. */
const BOX_CLASS = "flex cursor-pointer flex-col justify-center rounded-xl border px-3 py-2 text-left shadow-sm transition-colors select-none hover:border-info";
/** The name's type and wrapping, shared with the probe; the probe carries no clamp, so it reads the natural height. */
const NAME_CLASS = "text-[20px] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]";

interface BoxData extends Record<string, unknown> {
  node: LevelNode;
  /** Files it owns, sub-components included; ghosts show none. */
  files: number | null;
  /** It opens into sub-components. */
  opens: boolean;
  /** The search holds something, and it is not this. */
  dimmed: boolean;
  /** The level runs left to right, so arrows meet the box at its sides. */
  across: boolean;
  /** The box's height, grown by the name's measured height beyond one line. */
  height: number;
}

type BoxNode = Node<BoxData, "component">;

/** Measured heights by label string, for one loaded-font state: a name measured once is never probed again. */
const heightCache = new Map<string, number>();
let heightCacheFaces = -1;
let oneLineCache: number | null = null;

/**
 * The names' natural heights, read from hidden probes that wear the box's own classes. The browser, not a
 * simulation, decides how a name wraps — hyphens, CJK glyphs and unbroken tokens included — so the measurement
 * cannot drift from the render. Every probe is in the document before any height is read: one reflow per level.
 * Heights are cached by label string (cleared when a font face finishes loading), so only new names are probed.
 */
function measureNames(level: Level, faces: number): { natural: Map<string, number>; oneLine: number } {
  if (typeof document === "undefined") return { natural: new Map(), oneLine: 0 };
  if (faces !== heightCacheFaces) {
    heightCache.clear();
    heightCacheFaces = faces;
    oneLineCache = null;
  }
  const misses = level.nodes.filter((node) => !heightCache.has(node.name));
  if (misses.length === 0 && oneLineCache !== null) {
    return { natural: new Map(level.nodes.map((node) => [node.key, heightCache.get(node.name) ?? 0])), oneLine: oneLineCache };
  }
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;visibility:hidden;left:-9999px;top:0;pointer-events:none;";
  // Which font state measured this layout, for debugging a box that looks wrong in devtools.
  host.dataset.faces = String(faces);
  const probe = (name: string) => {
    const shell = document.createElement("div");
    shell.className = BOX_CLASS;
    shell.style.width = `${WIDTH}px`;
    const span = document.createElement("span");
    span.className = NAME_CLASS;
    span.textContent = name;
    shell.appendChild(span);
    host.appendChild(shell);
    return span;
  };
  try {
    document.body.appendChild(host);
    const one = oneLineCache === null ? probe("x") : null;
    // Dedupe by string: two nodes sharing a name measure once.
    const spans = new Map([...new Set(misses.map((node) => node.name))].map((name) => [name, probe(name)]));
    if (one !== null) oneLineCache = one.offsetHeight;
    for (const [name, span] of spans) heightCache.set(name, span.offsetHeight);
    return {
      natural: new Map(level.nodes.map((node) => [node.key, heightCache.get(node.name) ?? 0])),
      oneLine: oneLineCache ?? 0,
    };
  } finally {
    host.remove();
  }
}

/** The box's height: the base, grown by the name's measured height beyond one line, capped where the clamp cuts. */
function boxHeight(natural: number, oneLine: number): number {
  return HEIGHT + Math.min(natural, MAX_LINES * oneLine) - oneLine;
}

function Box({ data }: NodeProps<BoxNode>) {
  const { node, files, opens, across, dimmed, height } = data;
  const loose = node.index === null;
  return (
    <div
      role="button"
      tabIndex={0}
      data-touch="off"
      aria-label={(node.ghost ? "Go to " : "Open ") + node.name}
      // The name leads the tooltip: a name past the line clamp is ellipsized in the box, and this is where it reads in full.
      title={node.purpose ? `${node.name} · ${node.purpose}` : node.name}
      // The click bubbles to the ReactFlow node, which opens it as a pointer click does.
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.currentTarget.click();
      }}
      style={{ width: WIDTH, height }}
      className={cn(
        // No `backdrop-filter` on transformed ReactFlow nodes: iOS Safari drops child text compositing.
        BOX_CLASS,
        node.ghost ? "border-dashed bg-transparent text-muted-foreground" : "border-ring/70 bg-secondary text-foreground",
        loose && !node.ghost && "bg-muted/40 text-muted-foreground",
        dimmed && "opacity-25",
      )}
    >
      <Handle type="target" position={across ? Position.Left : Position.Top} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle type="source" position={across ? Position.Right : Position.Bottom} className="!size-1.5 !border-0 !bg-transparent" />
      {/* shrink-0 on both spans: a box that comes out too short must overflow visibly, not squeeze the name silently. */}
      <span
        className={NAME_CLASS + " shrink-0"}
        style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: MAX_LINES, overflow: "hidden" }}
      >{node.name}</span>
      <span className="flex shrink-0 items-center gap-1.5 truncate text-[15px] leading-snug tabular-nums text-muted-foreground">
        {node.ghost ? "Outside this part" : `${files} ${files === 1 ? "file" : "files"}`}
        {opens && <span className="text-info">· opens</span>}
      </span>
    </div>
  );
}

const NODE_TYPES: NodeTypes = { component: Box, frame: () => null };

interface RouteData extends Record<string, unknown> {
  /** dagre's route around the boxes, and where it put the label; none for a link left out of the layout. */
  points: { x: number; y: number }[];
  at: { x: number; y: number } | null;
  count: number;
  active: boolean;
  /** Another box is under the pointer, and this arrow does not touch it. */
  faded: boolean;
  onPick: () => void;
}

type RouteEdge = Edge<RouteData, "route">;

/**
 * A curve through every point of the route (Catmull-Rom), so it goes around the boxes where dagre led it, and through
 * the label's place, which is one of those points: a count always sits on its own line.
 */
export function smooth(points: { x: number; y: number }[]) {
  if (points.length < 2) return "";
  let path = `M${points[0]!.x},${points[0]!.y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [from, to] = [points[i]!, points[i + 1]!];
    const [before, after] = [points[i - 1] ?? from, points[i + 2] ?? to];
    path += ` C${from.x + (to.x - before.x) / 6},${from.y + (to.y - before.y) / 6} ${to.x - (after.x - from.x) / 6},${to.y - (after.y - from.y) / 6} ${to.x},${to.y}`;
  }
  return path;
}

function Route({ data, markerEnd, style, ...ends }: EdgeProps<RouteEdge>) {
  if (!data) return null;
  // A light link has no place in the layout; it is drawn straight across while one of its ends is pointed at.
  const [across, x, y] = getBezierPath(ends);
  const at = data.at ?? { x, y };
  return (
    <>
      <BaseEdge path={data.at === null ? across : smooth(data.points)} markerEnd={markerEnd} style={style} interactionWidth={18} />
      <EdgeLabelRenderer>
        <button
          data-touch="off"
          onClick={data.onPick}
          aria-label={`Show the ${data.count} imports`}
          style={{ transform: `translate(-50%, -50%) translate(${at.x}px, ${at.y}px)` }}
          className={cn(
            "nodrag nopan pointer-events-auto absolute rounded-full border bg-card px-2.5 text-[17px] tabular-nums transition-opacity",
            data.active ? "border-info text-info" : "text-muted-foreground hover:border-info hover:text-foreground",
            data.faded && "opacity-15",
          )}
        >
          {data.count}
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

/** The foot is the caption's and the zoom buttons', so no box ends up under them. */
const FIT_PADDING = { top: 0.04, left: 0.04, right: 0.04, bottom: "52px" } as const;

const EDGE_TYPES: EdgeTypes = { route: Route };

export const linkKey = (link: { from: string; to: string }) => link.from + "\n" + link.to;

/** Under this share of the level's heaviest link, a link waits to be pointed at. */
const LIGHT = 0.02;

/**
 * The links worth drawing at rest: each component's heaviest, so the map reads as a tree of what leans on what most.
 * All of a level's links at once cross each other past following; the rest show while their component is pointed at.
 */
export function mainLinks(level: Level): Set<string> {
  const main = new Set<string>();
  const most = Math.max(0, ...level.links.map((link) => link.imports.length));
  for (const node of level.nodes) {
    const own = level.links.filter((link) => link.from === node.key || link.to === node.key);
    if (own.length === 0) continue;
    const heaviest = own.reduce((best, link) => link.imports.length > best.imports.length ? link : best);
    // Next to the rest a handful of imports is noise, and its line only crosses the ones that matter.
    if (heaviest.imports.length >= most * LIGHT) main.add(linkKey(heaviest));
  }
  return main;
}

type Direction = "TB" | "LR";

/**
 * Importers before what they import, down the frame or across it. Each level has a dozen boxes or so, which dagre lays out at once.
 * The layout depends on the level alone, so selecting an arrow or any other render reuses it.
 */
function arrange(level: Level, main: ReadonlySet<string>, rankdir: Direction, heights: ReadonlyMap<string, number>) {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir, nodesep: 36, ranksep: 64, marginx: 8, marginy: 8 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of level.nodes) graph.setNode(node.key, { width: WIDTH, height: heights.get(node.key) ?? HEIGHT });
  // The label gets room of its own, so counts never sit on a box or on each other.
  const links = level.links.filter((link) => main.has(linkKey(link)));
  for (const link of links) graph.setEdge(link.from, link.to, { width: 40, height: 24, labelpos: "c" });
  dagre.layout(graph);
  const { width = 0, height = 0 } = graph.graph();
  return {
    rankdir,
    size: { width, height },
    boxes: new Map(level.nodes.map((node) => {
      const at = graph.node(node.key);
      const tall = heights.get(node.key) ?? HEIGHT;
      return [node.key, { x: (at?.x ?? 0) - WIDTH / 2, y: (at?.y ?? 0) - tall / 2 }];
    })),
    routes: new Map(links.map((link) => {
      const route = graph.edge(link.from, link.to);
      return [linkKey(link), { points: route?.points ?? [], at: { x: route?.x ?? 0, y: route?.y ?? 0 } }];
    })),
  };
}

/** The direction that comes out nearer the frame's own squarish shape, and so is drawn larger. */
function layout(level: Level, main: ReadonlySet<string>, faces: number) {
  // The probe reads the DOM, so a font that finishes loading (faces) must lay the level out again.
  const { natural, oneLine } = measureNames(level, faces);
  const heights = new Map([...natural].map(([key, height]) => [key, boxHeight(height, oneLine)]));
  const [down, across] = [arrange(level, main, "TB", heights), arrange(level, main, "LR", heights)];
  const longest = ({ size }: typeof down) => Math.max(size.width, size.height);
  return { ...(longest(across) < longest(down) ? across : down), heights };
}

/** Re-render when a font face finishes loading: font-display: swap subsets change the names' metrics. */
function subscribeFonts(notify: () => void) {
  document.fonts?.addEventListener("loadingdone", notify);
  return () => document.fonts?.removeEventListener("loadingdone", notify);
}

/** How many font faces are loaded — a snapshot that moves when a swap completes, unlike `fonts.status`. */
function loadedFaces() {
  return typeof document === "undefined" ? 0 : [...document.fonts].filter((face) => face.status === "loaded").length;
}

export function ComponentGraph({ level, files, opens, selected, find, onOpen, onInspect }: {
  level: Level;
  files: (node: LevelNode) => number | null;
  opens: (node: LevelNode) => boolean;
  /** The inspected arrow, by `linkKey`. */
  selected: string | null;
  /** Dims every component whose name and purpose do not hold it. */
  find: string;
  onOpen: (node: LevelNode) => void;
  onInspect: (link: LevelLink | null) => void;
}) {
  const main = useMemo(() => mainLinks(level), [level]);
  const faces = useSyncExternalStore(subscribeFonts, loadedFaces);
  const { boxes, routes, size, rankdir, heights } = useMemo(() => layout(level, main, faces), [level, main, faces]);
  // The view fits nodes only, and arrows swing out past the boxes: an empty node the size of the whole drawing keeps
  // them in the frame.
  const frame = useMemo((): Node => ({
    id: "frame", type: "frame", position: { x: 0, y: 0 }, data: {}, ...size,
    draggable: false, selectable: false, focusable: false, zIndex: -1, style: { pointerEvents: "none" },
  }), [size]);
  const nodes = useMemo((): BoxNode[] => level.nodes.map((node) => {
    const height = heights.get(node.key) ?? HEIGHT;
    return {
      id: node.key,
      type: "component",
      position: boxes.get(node.key) ?? { x: 0, y: 0 },
      data: { node, files: files(node), opens: opens(node), across: rankdir === "LR", dimmed: find !== "" && !`${node.name} ${node.purpose}`.toLowerCase().includes(find.toLowerCase()), height },
      // Sized up front: fitted before React Flow has measured them, the outer boxes would fall outside the frame.
      width: WIDTH,
      height,
      draggable: false,
      selectable: false,
    };
  }), [level, boxes, heights, files, opens, rankdir, find]);
  // Pointing at a box leaves only its own arrows drawn strongly: a dense level is unreadable all at once.
  const [pointed, setPointed] = useState<string | null>(null);
  const edges = useMemo((): RouteEdge[] => {
    const most = Math.max(1, ...level.links.map((l) => l.imports.length));
    const shown = level.links.filter((link) =>
      main.has(linkKey(link)) || linkKey(link) === selected || link.from === pointed || link.to === pointed);
    return shown.map((link) => {
      const key = linkKey(link);
      const active = key === selected;
      const touches = pointed !== null && (link.from === pointed || link.to === pointed);
      const faded = pointed !== null && !touches && !active;
      const color = active || touches ? "var(--info)" : "var(--muted-foreground)";
      return {
        id: key,
        type: "route",
        source: link.from,
        target: link.to,
        data: { ...(routes.get(key) ?? { points: [], at: null }), count: link.imports.length, active, faded, onPick: () => onInspect(link) },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 9, height: 9 },
        style: { stroke: color, strokeWidth: 1 + 2.5 * Math.log1p(link.imports.length) / Math.log1p(most), strokeOpacity: active || touches ? 1 : faded ? 0.1 : 0.65 },
      };
    });
  }, [level, main, routes, selected, pointed, onInspect]);
  const described = level.nodes.find((node) => node.key === pointed) ?? null;
  // Heights in the signature: a font swap or a rename moves boxes, and the view must fit them again.
  const signature = nodes.map((n) => `${n.id}:${n.height}`).join("|");
  return (
    <div className="relative h-[min(68vh,760px)] min-h-[300px] w-full overflow-hidden rounded-xl border bg-card">
      <ReactFlowProvider>
        <ReactFlow
          nodes={[frame, ...nodes]}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          fitView
          fitViewOptions={{ padding: FIT_PADDING, maxZoom: 0.85 }}
          minZoom={0.25}
          maxZoom={1.6}
          nodesConnectable={false}
          nodesDraggable={false}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => onOpen((node.data as BoxData).node)}
          onNodeMouseEnter={(_, node) => setPointed(node.id)}
          onNodeMouseLeave={() => setPointed(null)}
          onEdgeClick={(_, edge) => onInspect(level.links.find((link) => linkKey(link) === edge.id) ?? null)}
          onPaneClick={() => onInspect(null)}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
          <FitViewOnChange signature={signature} padding={FIT_PADDING} maxZoom={0.85} />
          <Controls
            showInteractive={false}
            position="bottom-right"
            orientation="horizontal"
            style={{ margin: 6 }}
            className="overflow-hidden rounded-md !shadow-none [--xy-controls-button-background-color:var(--secondary)] [--xy-controls-button-background-color-hover:var(--secondary-hover)] [--xy-controls-button-border-color:var(--border)] [--xy-controls-button-color:var(--muted-foreground)] [--xy-controls-button-color-hover:var(--foreground)]"
          />
        </ReactFlow>
      </ReactFlowProvider>
      <p className="pointer-events-none absolute right-24 bottom-0 left-0 truncate bg-card/90 px-3 py-2 text-[13px] text-muted-foreground">
        {described !== null ? (
          <><span className="font-medium text-foreground">{described.name}</span> {described.purpose}</>
        ) : main.size < level.links.length ? "Point at a component for what it does and its lighter links" : "Point at a component for what it does"}
      </p>
    </div>
  );
}
