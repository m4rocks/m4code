import {
  Background,
  BackgroundVariant,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Globe, Laptop, Monitor, Smartphone } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import type { ClientKind } from "@/protocol/ClientKind";
import { Popover, PopoverAnchor, PopoverContent } from "@/ui/popover";

import {
  transportLabel,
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
  isLocal?: boolean;
  isSelf?: boolean;
  selected: boolean;
  badge?: string;
}

type DeviceBadgeFlowNode = Node<BadgeNodeData, "deviceBadge">;

function NodeGlyph({ iconKind, label, isLocal }: { iconKind: "host" | ClientKind; label: string; isLocal?: boolean }) {
  if (iconKind === "browser") return <Globe aria-hidden className="size-[15px] shrink-0" />;
  if (iconKind === "mobile") return <Smartphone aria-hidden className="size-[15px] shrink-0" />;
  if (iconKind === "desktop") {
    return isLocal ? (
      <Laptop aria-hidden className="size-[15px] shrink-0" />
    ) : (
      <Monitor aria-hidden className="size-[15px] shrink-0" />
    );
  }
  return <DeviceIcon name={label} isLocal={isLocal} className="size-[15px] shrink-0" />;
}

function DeviceBadgeNode({ data }: NodeProps<DeviceBadgeFlowNode>) {
  const dotClass =
    data.dotTone === "online"
      ? "bg-state-open"
      : data.dotTone === "warn"
        ? "bg-warning"
        : data.dotTone === "discovered"
          ? "bg-muted-foreground/60"
          : "bg-muted-foreground/40";

  return (
    <div
      role="button"
      tabIndex={0}
      data-touch="off"
      aria-label={data.label}
      className={cn(
        // Avoid `backdrop-filter` on transformed ReactFlow nodes: iOS Safari drops child text compositing until a click
        // forces a repaint.
        "group relative flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 shadow-sm transition-colors select-none",
        data.isSelf
          ? "bg-card text-foreground"
          : data.dotTone === "discovered"
            ? "bg-card/85 text-muted-foreground hover:text-foreground"
            : "bg-card text-foreground ",
        data.selected && "border-primary ring-2 ring-primary/25",
      )}
    >
      <Handle type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="top" type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-transparent" />

      <span className="relative inline-flex shrink-0 text-muted-foreground group-hover:text-foreground">
        <NodeGlyph iconKind={data.iconKind} label={data.label} isLocal={data.isLocal} />
        <span
          aria-hidden
          className={cn("absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-card", dotClass)}
        />
      </span>

      <div className="flex flex-col leading-tight">
        <div className="flex items-center gap-1.5">
          <span className="block max-w-[130px] truncate text-[13px] font-medium">{data.label}</span>
          {data.badge ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10.5px] font-medium text-muted-foreground">
              {data.badge}
            </span>
          ) : null}
        </div>
        <span className="block max-w-[150px] truncate text-[11px] text-subtle-foreground">{data.subtitle}</span>
      </div>
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  deviceBadge: DeviceBadgeNode,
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
  if (host.discovered) return host.viaHostName ? `via ${host.viaHostName}` : "discovered";
  if (host.status === "reconnecting") return "reconnecting…";
  if (host.status === "connecting") return "connecting…";
  if (host.status === "offline") return "offline";
  return host.isLocal ? "this computer" : transportLabel(host.transport).toLowerCase();
}

function clientSubtitle(client: ScannedClient): string {
  const role = client.kind === "browser" ? "web" : client.kind === "mobile" ? "mobile" : "client";
  return client.online ? `${role} · online` : `${role} · paired`;
}

function buildGraph(
  snapshot: NetworkScanSnapshot,
  isDesktop: boolean,
  selfLabel: string,
  selected: SelectedMapTarget | null,
): { nodes: DeviceBadgeFlowNode[]; edges: Edge[] } {
  const nodes: DeviceBadgeFlowNode[] = [];
  const edges: Edge[] = [];

  const localHost = isDesktop ? snapshot.hosts.find((host) => host.isLocal) ?? null : null;
  const middleHosts = localHost ? snapshot.hosts.filter((host) => host.id !== localHost.id) : snapshot.hosts;
  // On hosted web, "this browser" is already shown as the anchor node on the left, so exclude `client.current`.
  const visibleClients = isDesktop
    ? snapshot.clients
    : snapshot.clients.filter((client) => !client.current);

  // Give each host enough room for its clients. The outer badges follow a shallow arc
  // so even one pair has a bend, and a busy host doesn't push its neighbours' clients apart.
  const ownerOf = (client: ScannedClient) =>
    middleHosts.find((host) => client.pairings.some((p) => p.hostId === host.id))?.id ?? client.hostId;
  const groups = new Map<string, ScannedClient[]>();
  for (const client of visibleClients) {
    const owner = ownerOf(client);
    const group = groups.get(owner) ?? [];
    group.push(client);
    groups.set(owner, group);
  }
  const span = (host: ScannedHost) => Math.max(1, groups.get(host.id)?.length ?? 0) * 92 + 34;
  const height = middleHosts.reduce((sum, host) => sum + span(host), 0);
  const anchor = { x: 0, y: middleHosts.length === 1 ? 64 : 0 };
  const positions = new Map<string, { x: number; y: number }>();
  if (localHost) positions.set(localHost.id, anchor);
  let y = -height / 2;
  for (const host of middleHosts) {
    const center = y + span(host) / 2;
    const arc = Math.cos(Math.PI * center / height);
    positions.set(host.id, { x: 226 + 72 * arc, y: center });
    y += span(host);
  }

  let anchorNodeId: string | null = null;
  if (!isDesktop) {
    anchorNodeId = "self";
    const connectedCount = snapshot.hosts.filter((h) => h.connected && h.status === "open").length;
    nodes.push({
      id: "self",
      type: "deviceBadge",
      position: anchor,
      data: {
        target: { kind: "self" },
        label: selfLabel,
        subtitle: connectedCount > 0 ? `this client · ${connectedCount} linked` : "this client",
        dotTone: connectedCount > 0 ? "online" : "offline",
        iconKind: "browser",
        isSelf: true,
        selected: selected?.kind === "self",
      },
    });
  } else if (localHost) {
    anchorNodeId = `host:${localHost.id}`;
    nodes.push({
      id: anchorNodeId,
      type: "deviceBadge",
      position: anchor,
      data: {
        target: { kind: "host", hostId: localHost.id },
        label: localHost.name,
        subtitle: hostSubtitle(localHost),
        dotTone: hostDotTone(localHost),
        iconKind: "host",
        isLocal: true,
        isSelf: true,
        selected: selected?.kind === "host" && selected.hostId === localHost.id,
      },
    });
  }

  middleHosts.forEach((host) => {
    const nodeId = `host:${host.id}`;
    const clientCount = visibleClients.filter((c) => c.pairings.some((p) => p.hostId === host.id)).length;
    nodes.push({
      id: nodeId,
      type: "deviceBadge",
      position: positions.get(host.id)!,
      data: {
        target: { kind: "host", hostId: host.id },
        label: host.name,
        subtitle: hostSubtitle(host),
        dotTone: hostDotTone(host),
        iconKind: "host",
        isLocal: host.isLocal,
        badge: clientCount > 0 ? `${clientCount}` : undefined,
        selected: selected?.kind === "host" && selected.hostId === host.id,
      },
    });

    if (anchorNodeId) {
      const active = host.connected && host.status === "open";
      const reconnecting = host.connected && (host.status === "connecting" || host.status === "reconnecting");
      edges.push({
        id: `anchor:${anchorNodeId}->${nodeId}`,
        source: anchorNodeId,
        target: nodeId,
        type: "default",
        animated: reconnecting,
        style: {
          stroke: active ? "var(--state-open)" : reconnecting ? "var(--warning)" : OFFLINE_STROKE,
          strokeWidth: active ? 1.75 : 1.25,
          strokeDasharray: host.discovered || !active ? "4 4" : undefined,
          opacity: active || reconnecting ? 1 : 0.7,
        },
      });
    }
  });

  // Peer-to-peer links between desktops.
  const middleHostIndex = new Map(middleHosts.map((h, i) => [h.id, i]));
  for (const link of snapshot.peerLinks) {
    // Skip edges involving localHost since anchor->middle already draws them.
    if (localHost && (link.source === localHost.id || link.target === localHost.id)) continue;
    const iA = middleHostIndex.get(link.source);
    const iB = middleHostIndex.get(link.target);
    if (iA === undefined || iB === undefined) continue;
    const [topId, bottomId] = iA < iB ? [link.source, link.target] : [link.target, link.source];
    edges.push({
      id: `peer:${link.id}`,
      source: `host:${topId}`,
      sourceHandle: "bottom",
      target: `host:${bottomId}`,
      targetHandle: "top",
      type: "default",
      style: {
        stroke: link.linked && link.reachable ? "var(--muted-foreground)" : OFFLINE_STROKE,
        strokeWidth: 1.25,
        strokeDasharray: "4 3",
        opacity: 0.75,
      },
    });
  }

  for (const [owner, clients] of groups) {
    const origin = positions.get(owner) ?? anchor;
    const left = owner === localHost?.id && middleHosts.length > 0;
    clients.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    clients.forEach((client, idx) => {
      const t = (idx + 0.5) / clients.length;
      const offset = clients.length === 1 ? (middleHosts.length > 1 ? 42 : 88) : (t - 0.5) * clients.length * 92;
      const radius = 222 + 64 * Math.sin(Math.PI * t);
      const nodeId = `client:${client.key}`;
      nodes.push({
        id: nodeId,
        type: "deviceBadge",
        position: { x: origin.x + (left ? -radius : radius), y: origin.y + offset },
        data: {
          target: { kind: "client", clientKey: client.key },
          label: client.name,
          subtitle: clientSubtitle(client),
          dotTone: client.online ? "online" : "offline",
          iconKind: client.kind,
          selected: selected?.kind === "client" && selected.clientKey === client.key,
        },
      });

      for (const { hostId } of client.pairings) {
        const ownerNodeId = `host:${hostId}`;
        if (!nodes.some((n) => n.id === ownerNodeId)) continue;
        edges.push({
          id: `client:${ownerNodeId}->${nodeId}`,
          source: left ? nodeId : ownerNodeId,
          target: left ? ownerNodeId : nodeId,
          type: "default",
          style: {
            stroke: client.online ? "var(--state-open)" : OFFLINE_STROKE,
            strokeWidth: client.online ? 1.5 : 1.15,
            strokeDasharray: client.online ? undefined : "3 3",
            opacity: client.online ? 0.85 : 0.7,
          },
        });
      }
    });
  }

  return { nodes, edges };
}

function FitViewOnChange({ signature }: { signature: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.28, duration: 220, maxZoom: 1.05 });
    });
    return () => window.cancelAnimationFrame(id);
  }, [fitView, signature]);
  return null;
}

export interface DevicesMapProps {
  snapshot: NetworkScanSnapshot;
  isDesktop: boolean;
  selfLabel: string;
  selected: SelectedMapTarget | null;
  onSelect: (target: SelectedMapTarget | null) => void;
  /** The selected device's details, shown in a popover under its badge. */
  details: ReactNode;
}

/** Where the clicked badge sits inside the map, for the details popover to hang from. */
interface AnchorBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function DevicesMap({ snapshot, isDesktop, selfLabel, selected, onSelect, details }: DevicesMapProps) {
  const frame = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<AnchorBox | null>(null);
  const { nodes, edges } = useMemo(
    () => buildGraph(snapshot, isDesktop, selfLabel, selected),
    [snapshot, isDesktop, selfLabel, selected],
  );
  const layoutSignature = JSON.stringify(nodes.map(({ id, position }) => [id, position.x, position.y]));

  return (
    <div
      ref={frame}
      className="relative min-h-[280px] w-full flex-1 overflow-hidden rounded-xl border border-border bg-inset/60"
    >
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.28, maxZoom: 1.05 }}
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
          <FitViewOnChange signature={layoutSignature} />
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
          className="w-[340px] max-w-[calc(100vw-1.5rem)] p-3.5"
        >
          {details}
        </PopoverContent>
      </Popover>
    </div>
  );
}
