import { ChevronRight, Network, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { basename } from "@/editor/editor.logic";
import { Button } from "@/ui/button";

import type { Connection } from "./map";
import { SourceLine } from "./SourceLine";

/** A file, or a line in it, the user picked to add to the message. */
export type Point = { path: string; line?: number };

export const row = "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent";
export const label = "flex items-center gap-2 text-xs font-medium text-muted-foreground";

export function Section<T>({ title, items, render }: { title?: ReactNode; items: T[]; render: (item: T) => ReactNode }) {
  const [limit, setLimit] = useState(8);
  return (
    <div className="min-w-0">
      {title && <h4 className={label + " mb-2 mt-4"}>{title}</h4>}
      {items.slice(0, limit).map(render)}
      {items.length > limit && <Button variant="ghost" size="xs" onClick={() => setLimit(limit + 20)}>Show more ({items.length - limit})</Button>}
    </div>
  );
}

export function Excerpt({ title, ...source }: React.ComponentProps<typeof SourceLine> & { title: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0 flex-1" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-1 [overflow-wrap:anywhere]">{title}</summary>
      {open && <SourceLine {...source} />}
    </details>
  );
}

export function Evidence({ edges, root, host, add, expanded }: {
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
        <div className="flex items-start gap-1" key={edge.from + ":" + edge.line + ":" + edge.specifier}>
          <Excerpt root={root} host={host} path={edge.from} line={edge.line} match={edge.specifier}
            title={<>{edge.from}:{edge.line}<code className="block text-foreground">{edge.specifier} → {edge.to}</code></>} />
          {add({ path: edge.from, line: edge.line })}
        </div>
      )} />
    </details>
  );
}

/** The way down from the project to what is open; a press goes back up to that step, or to the project for null. */
export function Crumbs({ name, root, steps, onGo, className, children }: {
  name: string;
  root: string;
  /** From the project's first level down, the open one last. */
  steps: { key: string; label: string }[];
  onGo: (key: string | null) => void;
  className: string;
  children?: ReactNode;
}) {
  const crumb = (open: boolean) => (open ? "text-foreground" : "hover:text-foreground");
  return (
    <nav aria-label={name} className={`${label} flex-wrap gap-1 ${className}`}>
      <button onClick={() => onGo(null)} className={`flex items-center gap-1 ${crumb(steps.length === 0)}`}>
        <Network size={14} />{basename(root)}
      </button>
      {steps.map((step, index) => {
        const open = index === steps.length - 1;
        return (
          <span key={step.key} className="flex items-center gap-1">
            <ChevronRight size={12} />
            <button onClick={() => onGo(step.key)} aria-current={open ? "location" : undefined} className={crumb(open)}>{step.label}</button>
          </span>
        );
      })}
      {children}
    </nav>
  );
}

/** The import lines behind an arrow or a neighbour, under what they connect. */
export function Inspector({ title, closeLabel, onClose, className, ...evidence }: Omit<React.ComponentProps<typeof Evidence>, "expanded"> & {
  title: ReactNode;
  closeLabel: string;
  onClose: () => void;
  className?: string;
}) {
  return (
    <div className={`rounded-xl border border-info/50 p-3 ${className ?? ""}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
        <Button size="icon-xs" variant="ghost" aria-label={closeLabel} onClick={onClose}><X /></Button>
      </div>
      <Evidence expanded {...evidence} />
    </div>
  );
}
