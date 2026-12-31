import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type FitViewOptions,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMemo, useRef, useState, type ReactNode } from "react";

import { ClientIcon, DeviceIcon } from "@/components/DeviceIcon";
import { FitViewOnChange } from "@/components/FitViewOnChange";
import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import type { ClientKind } from "@/protocol/ClientKind";
import { Popover, PopoverAnchor, PopoverContent } from "@/ui/popover";

import {
  type NetworkScanSnapshot,
  type ScannedClient,
  type ScannedHost,
} from "./deviceMap";

export type SelectedMapTarget =
  | { kind: "self" }
  | { kind: "host"; hostId: string }
  | { kind: "client"; clientKey: string };

interface BadgeNodeData extends Record<string, unknown> {
  target: SelectedMapTarget;
  label: string;
  subtitle: string;
  dotTone: "online" | "warn" | "offline" | "discovered";
  iconKind: "host" | ClientKind;
  selected: boolean;
}

/** Sizes of the map, in its own units: the smaller set keeps the text readable on a phone. */
const SIZES = {
  wide: { badge: 184, gap: 146, arc: 76 },
  narrow: { badge: 150, gap: 74, arc: 34 },
} as const;
const ROW_GAP = 76;

type DeviceBadgeFlowNode = Node<BadgeNodeData, "deviceBadge">;

function NodeGlyph({ iconKind, label, target }: Pick<BadgeNodeData, "iconKind" | "label" | "target">) {
  const className = "size-4 shrink-0";
  if (iconKind !== "host") return <ClientIcon kind={iconKind} className={className} />;
  return <DeviceIcon hostId={target.kind === "host" ? target.hostId : null} name={label} className={className} />;
}

const DOTS: Record<BadgeNodeData["dotTone"], string> = {
  online: "bg-state-open",
  warn: "bg-warning",
  discovered: "bg-muted-foreground/60",
  offline: "bg-muted-foreground/40",
};

/** Links leave and enter on either side: across to the other column, or around the outside within one. */
const HANDLES = [
  { id: "left-in", type: "target", position: Position.Left },
  { id: "left-out", type: "source", position: Position.Left },
  { id: "right-in", type: "target", position: Position.Right },
  { id: "right-out", type: "source", position: Position.Right },
] as const;

function DeviceBadgeNode({ data }: NodeProps<DeviceBadgeFlowNode>) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-touch="off"
      aria-label={data.label}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.currentTarget.click();
      }}
      className={cn(
        // Avoid `backdrop-filter` on transformed ReactFlow nodes: iOS Safari drops child text compositing until a click
        // forces a repaint.
        "group relative flex w-full cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 shadow-sm transition-colors select-none",
        data.dotTone === "discovered" ? "bg-card/85 text-muted-foreground hover:text-foreground" : "bg-card text-foreground",
        data.selected && "border-primary ring-2 ring-primary/25",
      )}
    >
      {HANDLES.map((handle) => (
        <Handle key={handle.id} {...handle} className="!size-1.5 !border-0 !bg-transparent" />
      ))}

      <span className="relative inline-flex shrink-0 text-muted-foreground group-hover:text-foreground">
        <NodeGlyph iconKind={data.iconKind} label={data.label} target={data.target} />
        <span
          aria-hidden
          className={cn("absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-card", DOTS[data.dotTone])}
        />
      </span>

      <div className="min-w-0 leading-tight">
        <span className="block truncate text-2sm font-medium">{data.label}</span>
        <span className="block truncate text-xs text-subtle-foreground">{data.subtitle}</span>
      </div>
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  deviceBadge: DeviceBadgeNode,
};

/** A link between two devices of one column: around its outside, further out the more devices it passes. */
function ArcEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, style, data }: EdgeProps) {
  const reach = Math.min(Number(data?.["most"]), 16 + Math.abs(targetY - sourceY) * 0.3) * (sourcePosition === Position.Left ? -1 : 1);
  return (
    <BaseEdge
      id={id}
      path={`M ${sourceX},${sourceY} C ${sourceX + reach},${sourceY} ${targetX + reach},${targetY} ${targetX},${targetY}`}
      style={style}
    />
  );
}

const EDGE_TYPES: EdgeTypes = {
  arc: ArcEdge,
};


/**
 * The link to a device that is offline or out of reach: still drawn, dashed and gray, so the map keeps its shape.
 * The border colour nearly vanished against the background, and the link looked gone.
 */
const OFFLINE_STROKE = "var(--subtle-foreground)";

function hostDotTone(host: ScannedHost): BadgeNodeData["dotTone"] {
  if (host.discovered) return "discovered";
  if (host.status === "open") return "online";
  if (host.status === "connecting" || host.status === "reconnecting") return "warn";
  return "offline";
}

function hostSubtitle(host: ScannedHost): string {
  // An unreachable host says why, rather than sitting greyed out with no explanation.
  if (host.status !== "open" && host.lastError) return host.lastError;
  if (host.discovered && !host.reachable) return "not reachable";
  if (host.discovered) return host.viaHostName ? `via ${host.viaHostName}` : "discovered";
  if (host.status === "reconnecting") return "reconnecting…";
  if (host.status === "connecting") return "connecting…";
  if (host.status === "offline") return "offline";
  if (host.isLocal) return "this computer";
  return host.access === "controlled" ? "Controlled only" : host.transport;
}

function clientSubtitle(client: ScannedClient): string {
  const role = client.kind === "browser" ? "web" : client.kind === "mobile" ? "mobile" : "client";
  return client.online ? `${role} · online` : `${role} · paired`;
}

/**
 * Two columns: the device in front of the user with the phones and browsers, and the other computers. Links between the
 * columns run straight across; those within one go around its outside, so no link runs behind a device.
 */
function buildGraph(
  snapshot: NetworkScanSnapshot,
  platformKind: ClientKind,
  selfLabel: string,
  selected: SelectedMapTarget | null,
  size: (typeof SIZES)[keyof typeof SIZES],
): { nodes: DeviceBadgeFlowNode[]; edges: Edge[] } {
  const isDesktop = platformKind === "desktop";
  const localHost = isDesktop ? (snapshot.hosts.find((host) => host.isLocal) ?? null) : null;
  const others = snapshot.hosts.filter((host) => host !== localHost);
  const clients = snapshot.clients
    // This browser is drawn as itself.
    .filter((client) => isDesktop || !client.current)
    .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));

  const hostData = (host: ScannedHost): BadgeNodeData => ({
    target: { kind: "host", hostId: host.id },
    label: host.name,
    subtitle: hostSubtitle(host),
    dotTone: hostDotTone(host),
    iconKind: "host",
    selected: selected?.kind === "host" && selected.hostId === host.id,
  });
  const linked = snapshot.hosts.filter((host) => host.connected);
  const self: [id: string, data: BadgeNodeData][] = localHost
    ? [[`host:${localHost.id}`, hostData(localHost)]]
    : isDesktop
      ? []
      : [["self", {
          target: { kind: "self" },
          label: selfLabel,
          subtitle: "this client",
          dotTone: linked.some((host) => host.status === "open") ? "online" : "offline",
          iconKind: platformKind,
          selected: selected?.kind === "self",
        }]];
  const left = clients.map((client): [string, BadgeNodeData] => [`client:${client.key}`, {
    target: { kind: "client", clientKey: client.key },
    label: client.name,
    subtitle: clientSubtitle(client),
    dotTone: client.online ? "online" : "offline",
    iconKind: client.kind,
    selected: selected?.kind === "client" && selected.clientKey === client.key,
  }]);
  // In the middle of its column, so its links fan out evenly.
  left.splice(Math.floor(left.length / 2), 0, ...self);
  const right = others.map((host): [string, BadgeNodeData] => [`host:${host.id}`, hostData(host)]);

  const column = (entries: [string, BadgeNodeData][], x: number): DeviceBadgeFlowNode[] =>
    entries.map(([id, data], row) => ({
      id,
      type: "deviceBadge",
      width: size.badge,
      position: { x, y: (row - (entries.length - 1) / 2) * ROW_GAP },
      data,
    }));
  const nodes = [...column(left, 0), ...column(right, size.badge + size.gap)];

  const columnOf = new Map(nodes.map((node) => [node.id, node.position.x]));
  const edges: Edge[] = [];
  const connect = (id: string, a: string, b: string, style: Edge["style"], animated = false): void => {
    const [from, to] = [columnOf.get(a), columnOf.get(b)];
    if (from === undefined || to === undefined) return;
    const [source, target] = from <= to ? [a, b] : [b, a];
    const side = from === 0 ? "left" : "right";
    edges.push({
      id,
      source,
      target,
      ...(from === to
        ? { type: "arc", data: { most: size.arc }, sourceHandle: `${side}-out`, targetHandle: `${side}-in` }
        : { type: "default", sourceHandle: "right-out", targetHandle: "left-in" }),
      animated,
      style,
    });
  };

  const anchorId = self[0]?.[0];
  if (anchorId !== undefined) {
    for (const host of others) {
      const active = host.connected && host.status === "open";
      const reconnecting = host.connected && (host.status === "connecting" || host.status === "reconnecting");
      connect(`anchor:${host.id}`, anchorId, `host:${host.id}`, {
        stroke: active ? "var(--state-open)" : reconnecting ? "var(--warning)" : OFFLINE_STROKE,
        strokeWidth: active ? 1.75 : 1.25,
        strokeDasharray: active ? undefined : "4 4",
        opacity: active || reconnecting ? 1 : 0.7,
      }, reconnecting);
    }
  }
  for (const link of snapshot.peerLinks) {
    // Those of this computer are drawn above.
    if (localHost && (link.source === localHost.id || link.target === localHost.id)) continue;
    connect(`peer:${link.id}`, `host:${link.source}`, `host:${link.target}`, {
      stroke: link.linked && link.reachable ? "var(--muted-foreground)" : OFFLINE_STROKE,
      strokeWidth: 1.25,
      strokeDasharray: "4 3",
      opacity: 0.75,
    });
  }
  for (const client of clients) {
    for (const { hostId } of client.pairings) {
      connect(`client:${client.key}->${hostId}`, `client:${client.key}`, `host:${hostId}`, {
        stroke: client.online ? "var(--state-open)" : OFFLINE_STROKE,
        strokeWidth: client.online ? 1.5 : 1.15,
        strokeDasharray: client.online ? undefined : "3 3",
        opacity: client.online ? 0.85 : 0.7,
      });
    }
  }
  return { nodes, edges };
}

export function DevicesMap({ snapshot, platformKind, selfLabel, selected, onSelect, details }: {
  snapshot: NetworkScanSnapshot;
  platformKind: ClientKind;
  selfLabel: string;
  selected: SelectedMapTarget | null;
  onSelect: (target: SelectedMapTarget | null) => void;
  /** The selected device's details, shown in a popover under its badge. */
  details: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  /** Where the clicked badge sits inside the map, for the details popover to hang from. */
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const size = useNarrow() ? SIZES.narrow : SIZES.wide;
  const { nodes, edges } = useMemo(
    () => buildGraph(snapshot, platformKind, selfLabel, selected, size),
    [snapshot, platformKind, selfLabel, selected, size],
  );
  // The fit counts the badges only, so each side with links around it keeps room for them. Keyed on the two
  // booleans (not the rebuilt edges), so a selection change alone keeps this padding's identity.
  const hasLeftArc = edges.some((edge) => edge.type === "arc" && edge.sourceHandle === "left-out");
  const hasRightArc = edges.some((edge) => edge.type === "arc" && edge.sourceHandle === "right-out");
  const padding = useMemo<FitViewOptions["padding"]>(
    () => ({
      left: `${hasLeftArc ? size.arc * 0.8 : 14}px`,
      right: `${hasRightArc ? size.arc * 0.8 : 14}px`,
      y: "18px",
    }),
    [hasLeftArc, hasRightArc, size],
  );
  // Ids and positions only: selection state rides in node data, and must not refit the camera.
  const layoutSignature = useMemo(
    () => JSON.stringify(nodes.map(({ id, position }) => [id, position.x, position.y])),
    [nodes],
  );

  return (
    <div
      ref={frame}
      className="relative min-h-[280px] w-full flex-1 overflow-hidden rounded-xl bg-card"
    >
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          fitView
          fitViewOptions={{ padding, maxZoom: 1.05 }}
          minZoom={0.35}
          maxZoom={1.5}
          nodesConnectable={false}
          elementsSelectable
          proOptions={{ hideAttribution: true }}
          onNodeClick={(event, node) => {
            const badge = (event.target as Element).closest(".react-flow__node");
            const bounds = frame.current?.getBoundingClientRect();
            if (badge === null || bounds === undefined) return;
            const box = badge.getBoundingClientRect();
            setAnchor({ left: box.left - bounds.left, top: box.top - bounds.top, width: box.width, height: box.height });
            onSelect((node.data as BadgeNodeData).target);
          }}
          onPaneClick={() => onSelect(null)}
          // The popover hangs from where the badge was; once the map pans or zooms it would point at nothing.
          onMoveStart={() => onSelect(null)}
          className="[&_.react-flow__edge-path]:transition-colors"
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
          <FitViewOnChange signature={layoutSignature} padding={padding} maxZoom={1.05} />
        </ReactFlow>
      </ReactFlowProvider>
      <Popover open={selected !== null && anchor !== null} onOpenChange={(open) => (open ? undefined : onSelect(null))}>
        {anchor === null ? null : (
          <PopoverAnchor asChild>
            <div aria-hidden className="pointer-events-none absolute" style={anchor} />
          </PopoverAnchor>
        )}
        <PopoverContent
          align="center"
          sideOffset={6}
          collisionPadding={12}
          // Opened by a click on the map: focus stays put rather than ringing the first button inside.
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="w-[340px] max-w-[calc(100vw-1.5rem)] p-4"
        >
          {details}
        </PopoverContent>
      </Popover>
    </div>
  );
}
