import { File as FileIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { api } from "@/runtime/api";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";

import { basename, dirname, joinPath } from "./editor.logic";
import { useEditor } from "./editorStore";

const RESULT_LIMIT = 50;
const DEBOUNCE_MS = 120;

/**
 * Mod+P: the host's file search for the open session's folder, opened into a tab. The query goes to `files.search`
 * rather than a client-side index, so it sees the whole tree except what git ignores (the tree lists that, greyed).
 */
export function QuickOpen({ root }: { root: string | null }) {
  const open = useEditor((store) => store.quickOpen);
  const setOpen = useEditor((store) => store.setQuickOpen);
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<{ text: string; paths: string[]; error: string | null } | null>(null);
  const text = query.trim();

  useEffect(() => {
    if (!open || root === null || text === "") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .searchFiles(root, text, RESULT_LIMIT)
        .then((paths) => {
          if (!cancelled) setAnswer({ text, paths, error: null });
        })
        .catch((failure: unknown) => {
          if (!cancelled) setAnswer({ text, paths: [], error: String(failure) });
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, root, text]);

  // Answers carry the query they belong to: typing again empties the list instead of showing stale results.
  const fresh = answer !== null && answer.text === text;
  const results = fresh ? answer.paths : [];
  const error = fresh ? answer.error : null;

  function choose(relative: string): void {
    if (root === null) return;
    useEditor.getState().open({ kind: "file", path: joinPath(root, relative) });
    setOpen(false);
    setQuery("");
  }

  const hint =
    root === null
      ? "Open a session first: the file search runs in its folder."
      : text === ""
        ? "Type part of a file name."
        : "No file matches.";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <DialogContent className="overflow-hidden p-0" showCloseButton={false}>
        <DialogHeader className="sr-only">
          <DialogTitle>Open a file</DialogTitle>
          <DialogDescription>Search the open session's folder and open the result in a tab.</DialogDescription>
        </DialogHeader>
        <Command shouldFilter={false} className="bg-popover">
          <CommandInput placeholder="Search files…" value={query} onValueChange={setQuery} />
          <CommandList>
            {error === null && results.length === 0 && <CommandEmpty>{hint}</CommandEmpty>}
            {error !== null && <p className="px-3 py-4 text-xs text-destructive">{error}</p>}
            {results.length > 0 && (
              <CommandGroup>
                {results.map((relative) => (
                  <CommandItem key={relative} value={relative} onSelect={() => choose(relative)}>
                    <FileIcon aria-hidden />
                    <span className="truncate">{basename(relative)}</span>
                    <span className="ml-auto truncate text-xs text-subtle-foreground">{dirname(relative)}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
