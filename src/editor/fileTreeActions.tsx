import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { create } from "zustand";

import { notifyFailure } from "@/chat/actions";
import type { DirEntry } from "@/protocol/DirEntry";
import { activeSessionHostId, api } from "@/runtime/api";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/alert-dialog";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";

import { basename, dirname, isSamePath, joinPath, tabKey } from "./editor.logic";
import { useEditor } from "./editorStore";

/**
 * What the file tree's menu does to files on the host: new files and folders, rename, delete, and cut, copy and paste
 * within the tree. The clipboard is the app's own (the host's files are not on this device's clipboard), and a name or a
 * confirmation is asked for in one dialog the tree draws.
 */

type Prompt =
  | { kind: "new"; folder: string; dir: boolean }
  | { kind: "rename"; entry: DirEntry }
  | { kind: "delete"; entry: DirEntry };

interface FileTreeUi {
  clipboard: { hostId: string | null; path: string; cut: boolean } | null;
  prompt: Prompt | null;
  setClipboard: (clipboard: FileTreeUi["clipboard"]) => void;
  ask: (prompt: Prompt | null) => void;
}

export const useFileTreeUi = create<FileTreeUi>()((set) => ({
  clipboard: null,
  prompt: null,
  setClipboard: (clipboard) => set({ clipboard }),
  ask: (prompt) => set({ prompt }),
}));

/** Whether `path` is `folder` or inside it. */
function within(path: string, folder: string): boolean {
  const base = folder.replace(/[\\/]+$/, "");
  return isSamePath(path, base) || path.replace(/\\/g, "/").startsWith(`${base.replace(/\\/g, "/")}/`);
}

/** Tabs showing a file that has moved or gone close, rather than saving into a path that no longer exists. */
function closeTabsUnder(path: string, hostId: string | null): void {
  const editor = useEditor.getState();
  for (const tab of editor.tabs) {
    if (tab.kind === "file" && tab.hostId === hostId && within(tab.path, path)) useEditor.getState().closeTab(tab);
  }
}

/** A folder's listing is cached by the tree, so every change asks for the tree to be read again. */
export function useTreeRefresh(root: string): () => void {
  const queries = useQueryClient();
  return () => void queries.invalidateQueries({ queryKey: ["files", root] });
}

/** Pastes what was cut or copied into `folder`: a cut moves, a copy lands under a free name. */
export async function pasteInto(folder: string, refresh: () => void): Promise<void> {
  const clipboard = useFileTreeUi.getState().clipboard;
  if (clipboard === null) return;
  try {
    if (clipboard.hostId !== activeSessionHostId()) throw new Error("Paste on the device you copied from.");
    if (clipboard.cut) {
      const to = joinPath(folder, basename(clipboard.path));
      if (!isSamePath(to, clipboard.path)) {
        await api.renameFile(clipboard.path, to);
        useEditor.getState().moveFiles(clipboard.hostId, clipboard.path, to);
      }
      useFileTreeUi.getState().setClipboard(null);
    } else {
      await api.copyFile(clipboard.path, folder);
    }
  } catch (error) {
    notifyFailure("Could not paste", error);
  } finally {
    refresh();
  }
}

function validName(name: string): string | null {
  if (name.trim() === "") return "Give it a name.";
  if (/[\\/]/.test(name)) return "A name cannot hold a slash.";
  if (name === "." || name === "..") return "That name is taken by the folder itself.";
  return null;
}

function NameDialog({ prompt, onDone }: { prompt: Extract<Prompt, { kind: "new" | "rename" }>; onDone: () => void }) {
  const [name, setName] = useState(prompt.kind === "rename" ? prompt.entry.name : "");
  const [busy, setBusy] = useState(false);
  const problem = validName(name);
  const title = prompt.kind === "rename" ? `Rename ${prompt.entry.name}` : prompt.dir ? "New folder" : "New file";

  const submit = async () => {
    if (problem !== null || busy) return;
    setBusy(true);
    try {
      const hostId = activeSessionHostId();
      if (prompt.kind === "rename") {
        const to = joinPath(dirname(prompt.entry.path) ?? "", name);
        if (!isSamePath(to, prompt.entry.path)) {
          await api.renameFile(prompt.entry.path, to);
          useEditor.getState().moveFiles(hostId, prompt.entry.path, to);
        }
      } else {
        const path = joinPath(prompt.folder, name);
        await api.createFile(path, prompt.dir);
        if (!prompt.dir) useEditor.getState().open({ kind: "file", path, hostId });
      }
      onDone();
    } catch (error) {
      notifyFailure(prompt.kind === "rename" ? "Could not rename it" : "Could not create it", error);
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onDone()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="flex flex-col gap-3"
        >
          <Input
            autoFocus
            value={name}
            aria-label="Name"
            placeholder={prompt.kind === "new" && prompt.dir ? "folder" : "file.ts"}
            onChange={(event) => setName(event.currentTarget.value)}
            onFocus={(event) => {
              // A rename starts with the name selected up to its extension, as file managers do.
              if (prompt.kind !== "rename" || prompt.entry.dir) return event.currentTarget.select();
              const dot = name.lastIndexOf(".");
              event.currentTarget.setSelectionRange(0, dot > 0 ? dot : name.length);
            }}
          />
          {name !== "" && problem !== null ? <p className="text-[12.5px] text-destructive">{problem}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onDone}>
              Cancel
            </Button>
            <Button type="submit" disabled={problem !== null || busy}>
              {prompt.kind === "rename" ? "Rename" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The dialog the tree's menu asked for, if any: a name for a new or renamed entry, or a delete to confirm. */
export function FileTreeDialogs({ root }: { root: string }) {
  const prompt = useFileTreeUi((state) => state.prompt);
  const refresh = useTreeRefresh(root);
  const done = () => {
    useFileTreeUi.getState().ask(null);
    refresh();
  };
  if (prompt === null) return null;
  if (prompt.kind !== "delete") return <NameDialog key={JSON.stringify(prompt)} prompt={prompt} onDone={done} />;
  const { entry } = prompt;
  const hostId = activeSessionHostId();
  const editor = useEditor.getState();
  const dirty = editor.tabs.some((tab) =>
    tab.kind === "file" && tab.hostId === hostId && within(tab.path, entry.path) && editor.drafts[tabKey(tab)] !== undefined,
  );
  return (
    <AlertDialog open onOpenChange={(open) => !open && useFileTreeUi.getState().ask(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${entry.name}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {entry.dir
              ? "The folder and everything in it are deleted from the host. This cannot be undone."
              : "The file is deleted from the host. This cannot be undone."}
            {dirty && " This also discards unsaved edits in the editor."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              void api
                .deleteFile(entry.path, hostId)
                .then(() => {
                  closeTabsUnder(entry.path, hostId);
                  const clipboard = useFileTreeUi.getState().clipboard;
                  if (clipboard?.hostId === hostId && within(clipboard.path, entry.path)) useFileTreeUi.getState().setClipboard(null);
                })
                .catch((error: unknown) => notifyFailure(`Could not delete ${entry.name}`, error))
                .finally(done);
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
