import { useQuery } from "@tanstack/react-query";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import { useState } from "react";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { DirEntry } from "@/protocol/DirEntry";
import { api } from "@/runtime/api";
import { lastPathSegment } from "@/sessions/sessionList.logic";
import { ScrollArea } from "@/ui/scroll-area";

import { useEditor } from "./editorStore";

/**
 * The editor's file list: the project's folders and files, read one folder at a time as it opens (the host leaves
 * out what git ignores), and a click opens the file in a tab.
 */
export function FileTree({ root }: { root: string }) {
  return (
    <nav aria-label="Files" className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center px-3 text-[11px] font-semibold text-subtle-foreground uppercase">
        <span className="truncate" title={root}>
          {lastPathSegment(root)}
        </span>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div role="tree" className="pb-2">
          <Level root={root} path={null} depth={0} />
        </div>
      </ScrollArea>
    </nav>
  );
}

function Level({ root, path, depth }: { root: string; path: string | null; depth: number }) {
  const listing = useQuery<DirEntry[]>({
    queryKey: ["files", root, path],
    queryFn: () => api.listFiles(root, path ?? undefined),
    staleTime: 10_000,
  });
  if (listing.isError) {
    return <p className="px-3 py-1 text-xs text-destructive">{messageOf(listing.error)}</p>;
  }
  return (
    <>
      {(listing.data ?? []).map((entry) =>
        entry.dir ? (
          <FolderNode key={entry.path} root={root} entry={entry} depth={depth} />
        ) : (
          <FileNode key={entry.path} entry={entry} depth={depth} />
        ),
      )}
    </>
  );
}

/** Each level steps in by 12px, past the row's own 8px. */
function indent(depth: number) {
  return { paddingLeft: 8 + depth * 12 };
}

const row =
  "flex h-[24px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left text-[12.5px] outline-none hover:bg-row-hover focus-visible:bg-row-hover";

function FolderNode({ root, entry, depth }: { root: string; entry: DirEntry; depth: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div role="treeitem" aria-expanded={open} aria-selected={false}>
      <button type="button" onClick={() => setOpen((was) => !was)} className={row} style={indent(depth)}>
        <ChevronRight
          aria-hidden
          className={cn("size-3 shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")}
        />
        {open ? (
          <FolderOpen aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate text-foreground">{entry.name}</span>
      </button>
      {open ? (
        <div role="group">
          <Level root={root} path={entry.path} depth={depth + 1} />
        </div>
      ) : null}
    </div>
  );
}

function FileNode({ entry, depth }: { entry: DirEntry; depth: number }) {
  const active = useEditor((store) => {
    const tab = store.tabs[store.active];
    return tab?.kind === "file" && tab.path === entry.path;
  });
  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={active}
      onClick={() => useEditor.getState().open({ kind: "file", path: entry.path })}
      className={cn(row, active && "bg-row-active text-foreground")}
      // The chevron's 12px plus its gap, so a file lines up with its folder's name.
      style={{ paddingLeft: 8 + depth * 12 + 18 }}
    >
      <File aria-hidden className="size-3.5 shrink-0 text-subtle-foreground" />
      <span className="truncate text-foreground/90">{entry.name}</span>
    </button>
  );
}
