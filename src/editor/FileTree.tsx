import { useQuery } from "@tanstack/react-query";
import {
  AtSign,
  ChevronRight,
  ClipboardPaste,
  Copy,
  File,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Link,
  Pencil,
  Scissors,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { copyText, notifyFailure } from "@/chat/actions";
import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { DirEntry } from "@/protocol/DirEntry";
import { activeSessionHostId, api } from "@/runtime/api";
import { lastPathSegment } from "@/lib/path";
import { usePlatform } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { openTerminalIn } from "@/terminal/tabs.logic";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/ui/context-menu";
import { ScrollArea } from "@/ui/scroll-area";

import { basename, dirname, isSamePath, relativePath } from "./editor.logic";
import { useEditor } from "./editorStore";
import { FileTreeDialogs, pasteInto, useFileTreeUi, useTreeRefresh } from "./fileTreeActions";

/**
 * The editor's file list: the project's folders and files, read one folder at a time as it opens (what git ignores
 * shows greyed), and a click opens the file in a tab. A right click on a row, or on the space under the rows,
 * offers what else there is to do (`fileTreeActions.tsx` does the work on the host).
 */
export function FileTree({ root }: { root: string }) {
  return (
    <nav aria-label="Files" className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center px-3 text-[12px] font-semibold text-subtle-foreground uppercase">
        <span className="truncate" title={root}>
          {lastPathSegment(root)}
        </span>
      </div>
      <EntryMenu root={root} entry={{ name: lastPathSegment(root), path: root, dir: true, ignored: false }} isRoot>
        <div className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <div role="tree" className="pb-2">
              <Level root={root} path={null} depth={0} />
            </div>
          </ScrollArea>
        </div>
      </EntryMenu>
      <FileTreeDialogs root={root} />
    </nav>
  );
}

function Level({ root, path, depth }: { root: string; path: string | null; depth: number }) {
  const hostId = activeSessionHostId();
  const listing = useQuery<DirEntry[]>({
    queryKey: ["files", root, path, hostId],
    queryFn: () => api.listFiles(root, path ?? undefined, hostId),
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
          <FileNode key={entry.path} root={root} entry={entry} depth={depth} />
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
  "flex h-[24px] w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left text-[13.5px] outline-none hover:bg-row-hover focus-visible:bg-row-hover";

function EntryMenu({
  root,
  entry,
  isRoot = false,
  children,
}: {
  root: string;
  entry: DirEntry;
  /** The tree's own folder, under the rows: what can be made or pasted there, and nothing that would move or remove it. */
  isRoot?: boolean;
  children: ReactNode;
}) {
  const platform = usePlatform();
  const threadId = useSelection((state) => state.threadId);
  const clipboard = useFileTreeUi((state) => state.clipboard);
  const refresh = useTreeRefresh(root);
  const relative = relativePath(root, entry.path);
  // What is made or pasted on a file lands beside it; a file has no window of its own in a file manager either.
  const folder = entry.dir ? entry.path : (dirname(entry.path) ?? root);
  const revealLabel =
    platform?.platformName === "macos" ? "Reveal in Finder" : platform?.platformName === "windows" ? "Show in Explorer" : "Show in folder";

  // The menu hands focus back to the row it opened from as it closes, which would take it from the message box.
  const keepFocus = useRef(false);
  const mention = () => {
    keepFocus.current = true;
    useComposerDraft.getState().insert(threadId ?? NEW_SESSION_DRAFT, { kind: "file", path: relative });
  };
  const terminal = () => {
    openTerminalIn(folder);
  };
  const ask = useFileTreeUi.getState().ask;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        className="w-56"
        onCloseAutoFocus={(event) => {
          if (!keepFocus.current) return;
          keepFocus.current = false;
          event.preventDefault();
        }}
      >
        <ContextMenuItem onSelect={() => ask({ kind: "new", folder, dir: false })}>
          <FilePlus aria-hidden />
          New file…
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => ask({ kind: "new", folder, dir: true })}>
          <FolderPlus aria-hidden />
          New folder…
        </ContextMenuItem>
        <ContextMenuSeparator />
        {entry.dir ? null : (
          <ContextMenuItem onSelect={() => useEditor.getState().open({ kind: "file", path: entry.path })}>
            <FileText aria-hidden />
            Open
          </ContextMenuItem>
        )}
        {isRoot ? null : (
          <ContextMenuItem onSelect={mention}>
            <AtSign aria-hidden />
            Add to message
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={terminal}>
          <SquareTerminal aria-hidden />
          Open terminal here
        </ContextMenuItem>
        <ContextMenuSeparator />
        {isRoot ? null : (
          <>
            <ContextMenuItem onSelect={() => useFileTreeUi.getState().setClipboard({ hostId: activeSessionHostId(), path: entry.path, cut: true })}>
              <Scissors aria-hidden />
              Cut
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => useFileTreeUi.getState().setClipboard({ hostId: activeSessionHostId(), path: entry.path, cut: false })}>
              <Copy aria-hidden />
              Copy
            </ContextMenuItem>
          </>
        )}
        <ContextMenuItem disabled={clipboard === null} onSelect={() => void pasteInto(folder, refresh)}>
          <ClipboardPaste aria-hidden />
          {clipboard === null ? "Paste" : `Paste ${basename(clipboard.path)}`}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => copyText(entry.path)}>
          <Link aria-hidden />
          Copy path
        </ContextMenuItem>
        {isRoot ? null : (
          <ContextMenuItem onSelect={() => copyText(relative)}>
            <Link aria-hidden />
            Copy relative path
          </ContextMenuItem>
        )}
        <ContextMenuItem
          onSelect={() => void api.revealFolder(folder).catch((error: unknown) => notifyFailure("Could not open the folder", error))}
        >
          <FolderSearch aria-hidden />
          {revealLabel}
        </ContextMenuItem>
        {isRoot ? null : (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => ask({ kind: "rename", entry })}>
              <Pencil aria-hidden />
              Rename…
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onSelect={() => ask({ kind: "delete", entry })}>
              <Trash2 aria-hidden />
              Delete…
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function FolderNode({ root, entry, depth }: { root: string; entry: DirEntry; depth: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div role="treeitem" aria-expanded={open} aria-selected={false}>
      <EntryMenu root={root} entry={entry}>
        <button type="button" onClick={() => setOpen((was) => !was)} className={row} style={indent(depth)}>
          <ChevronRight
            aria-hidden
            className={cn("size-[13px] shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")}
          />
          {open ? (
            <FolderOpen aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
          ) : (
            <Folder aria-hidden className="size-[15px] shrink-0 text-muted-foreground" />
          )}
          <span className={cn("truncate", entry.ignored ? "text-subtle-foreground" : "text-foreground")}>{entry.name}</span>
        </button>
      </EntryMenu>
      {open ? (
        <div role="group">
          <Level root={root} path={entry.path} depth={depth + 1} />
        </div>
      ) : null}
    </div>
  );
}

function FileNode({ root, entry, depth }: { root: string; entry: DirEntry; depth: number }) {
  const active = useEditor((store) => {
    const tab = store.tabs[store.active];
    return tab?.kind === "file" && isSamePath(tab.path, entry.path);
  });
  return (
    <EntryMenu root={root} entry={entry}>
      <button
        type="button"
        role="treeitem"
        aria-selected={active}
        onClick={() => useEditor.getState().open({ kind: "file", path: entry.path })}
        className={cn(row, active && "bg-row-active text-foreground")}
        // The chevron's 12px plus its gap, so a file lines up with its folder's name.
        style={{ paddingLeft: 8 + depth * 12 + 18 }}
      >
        <File aria-hidden className="size-[15px] shrink-0 text-subtle-foreground" />
        <span className={cn("truncate", entry.ignored ? "text-subtle-foreground" : "text-foreground/90")}>{entry.name}</span>
      </button>
    </EntryMenu>
  );
}
