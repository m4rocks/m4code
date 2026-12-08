import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, CircleAlert } from "lucide-react";
import { useState } from "react";

import type { GitFile } from "@/protocol/GitFile";
import { cn } from "@/lib/utils";

import { buildTree, changeLetter, changeLabel, directoryPaths, treeTotals, visibleRows, type ChangeKind } from "./changes.logic";

/**
 * The working tree as a tree: folders first, one row per changed file with its porcelain letter and line
 * counts. Folders open by default; the header collapses the lot.
 */

const LETTER_TONE: Record<ChangeKind, string> = {
  added: "text-success",
  untracked: "text-success",
  deleted: "text-destructive",
  conflict: "text-warning",
  renamed: "text-info",
  modified: "text-muted-foreground",
};

const INDENT = 10;

export interface ChangedFilesTreeProps {
  files: GitFile[];
  onOpenFile: (path: string) => void;
}

export function ChangedFilesTree({ files, onOpenFile }: ChangedFilesTreeProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const tree = buildTree(files);
  const rows = visibleRows(tree, collapsed);
  const totals = treeTotals(tree);
  const folders = directoryPaths(tree);
  const everythingCollapsed = folders.length > 0 && folders.every((path) => collapsed.has(path));
  const toggle = (path: string) => {
    const next = new Set(collapsed);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setCollapsed(next);
  };
  const toggleAll = () => setCollapsed(everythingCollapsed ? new Set() : new Set(folders));

  return (
    <div className="flex flex-col">
      <div className="flex h-6 items-center gap-1 px-1">
        <span className="text-[10px] text-subtle-foreground">
          {totals.files === 1 ? "1 file" : `${totals.files} files`}
        </span>
        {totals.added > 0 && (
          <span className="text-[10px] text-success tabular-nums">+{totals.added}</span>
        )}
        {totals.removed > 0 && (
          <span className="text-[10px] text-destructive tabular-nums">−{totals.removed}</span>
        )}
        {folders.length > 0 && (
          <button
            type="button"
            aria-label={everythingCollapsed ? "Expand all folders" : "Collapse all folders"}
            onClick={toggleAll}
            className="ml-auto inline-flex size-5 items-center justify-center rounded text-subtle-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50"
          >
            {everythingCollapsed ? (
              <ChevronsUpDown aria-hidden="true" className="size-3" />
            ) : (
              <ChevronsDownUp aria-hidden="true" className="size-3" />
            )}
          </button>
        )}
      </div>
      <ul className="flex flex-col">
        {rows.map(({ node, depth }) => {
          const indent = { paddingLeft: `${depth * INDENT}px` };
          if (node.kind === "directory") {
            const open = !collapsed.has(node.path);
            return (
              <li key={`dir:${node.path}`}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggle(node.path)}
                  style={indent}
                  className="flex h-6 w-full items-center gap-1 rounded-md pr-1 text-left outline-none hover:bg-row-hover focus-visible:ring-[2px] focus-visible:ring-ring/50"
                >
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "size-3 shrink-0 text-subtle-foreground transition-transform",
                      open && "rotate-90",
                    )}
                  />
                  {open ? (
                    <FolderOpen aria-hidden="true" className="size-3.5 shrink-0 text-subtle-foreground" />
                  ) : (
                    <Folder aria-hidden="true" className="size-3.5 shrink-0 text-subtle-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">{node.name}</span>
                  <span className="shrink-0 text-[10px] text-subtle-foreground tabular-nums">{node.files}</span>
                </button>
              </li>
            );
          }
          const { change } = node;
          const tone = LETTER_TONE[change.kind];
          return (
            <li key={`file:${node.path}`}>
              <button
                type="button"
                onClick={() => onOpenFile(change.path)}
                style={{ paddingLeft: `${depth * INDENT + 12}px` }}
                title={change.path}
                className="flex h-6 w-full items-center gap-1.5 rounded-md pr-1 text-left outline-none hover:bg-row-hover focus-visible:ring-[2px] focus-visible:ring-ring/50"
              >
                {change.kind === "conflict" ? (
                  <CircleAlert aria-hidden="true" className={cn("size-3 shrink-0", tone)} />
                ) : (
                  <span aria-hidden="true" className={cn("w-2 shrink-0 font-mono text-[10px]", tone)}>
                    {changeLetter(change.kind)}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={changeLabel(change.kind)}>
                  {node.name}
                </span>
                {change.added > 0 && (
                  <span className="shrink-0 font-mono text-[10px] text-success tabular-nums">+{change.added}</span>
                )}
                {change.removed > 0 && (
                  <span className="shrink-0 font-mono text-[10px] text-destructive tabular-nums">−{change.removed}</span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
