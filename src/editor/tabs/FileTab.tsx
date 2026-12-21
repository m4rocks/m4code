import { Editor } from "@monaco-editor/react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";
import { RpcError } from "@/runtime/rpc";
import { Button } from "@/ui/button";

import { tabKey, fileProblem, fileProblemMessage, languageForPath, type FileProblem } from "../editor.logic";
import { useEditor, type EditorTab } from "../editorStore";
import { EDITOR_OPTIONS, modelPath, monacoTheme } from "../monacoSetup";
import { ensureLanguageServer } from "../languageServer";
import { useFileChanged } from "../useFileChanged";
import { useThemeMode } from "@/hooks/useThemeMode";

type View =
  | { kind: "loading" }
  | { kind: "problem"; problem: FileProblem; size: number }
  | { kind: "ready"; text: string };

const MAX_CACHED_FILES = 40;
const fileViewCache = new Map<string, Exclude<View, { kind: "loading" }>>();

function rememberFileView(path: string, next: Exclude<View, { kind: "loading" }>): void {
  fileViewCache.delete(path);
  if (fileViewCache.size >= MAX_CACHED_FILES) {
    const oldest = fileViewCache.keys().next();
    if (!oldest.done) fileViewCache.delete(oldest.value);
  }
  fileViewCache.set(path, next);
}

/** The save under way for each file, so two quick ones land in the order they were made. */
const saving = new Map<string, Promise<void>>();

/**
 * One file in the editor: Monaco on the host's copy of it. Mod+S writes it back; the dirty dot in the tab bar comes
 * from the store, so an unsaved edit survives a look at another tab. A file the host says is binary or enormous
 * shows a sentence instead of the editor. When the file changes on disk under an unsaved edit (an agent wrote it),
 * nothing is saved until the reader picks which one stays.
 */
export function FileTab({ tab, root }: { tab: Extract<EditorTab, { kind: "file" }>; root: string | null }) {
  const { path, hostId } = tab;
  const key = tabKey(tab);
  const mode = useThemeMode();
  const draft = useEditor((store) => store.drafts[key]);
  const base = useEditor((store) => store.bases[key]);
  const setDraft = useEditor((store) => store.setDraft);
  const revision = useFileChanged(path, hostId);
  const [reread, setReread] = useState(0);
  /** The file was deleted under an unsaved edit, which stays on screen to be saved again or dropped. */
  const [gone, setGone] = useState(false);
  const language = languageForPath(path);

  useEffect(() => {
    if (root !== null) ensureLanguageServer(root, language, hostId);
  }, [root, language, hostId]);
  const [view, setView] = useState<View>(() => fileViewCache.get(key) ?? { kind: "loading" });
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .readFile(path, hostId)
      .then((file) => {
        if (cancelled) return;
        setGone(false);
        const problem = fileProblem(file);
        if (problem !== null) {
          const next: Exclude<View, { kind: "loading" }> = { kind: "problem", problem, size: file.size };
          rememberFileView(key, next);
          setView(next);
          return;
        }
        const nextText = file.text ?? "";
        const prevCached = fileViewCache.get(key);
        const unchanged = prevCached?.kind === "ready" && prevCached.text === nextText;
        const next: Exclude<View, { kind: "loading" }> = { kind: "ready", text: nextText };
        rememberFileView(key, next);
        // The disk copy always lands in the view, even with an unsaved edit in front of it: the draft is what the
        // reader sees, and the view is the baseline a save leaves behind. Skipping it here used to leave the tab
        // on "Reading file…" forever once the draft was saved away.
        setView(next);
        // Someone else wrote exactly what is unsaved here: there is nothing left to save.
        if (useEditor.getState().drafts[key] === nextText) useEditor.getState().saved(key, nextText);
        // A draft keeps the mounted editor as it is, and an unchanged SWR revalidation does not remount Monaco.
        if (!unchanged && useEditor.getState().drafts[key] === undefined) {
          setGeneration((current) => current + 1);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof RpcError && error.code === "not_found" && useEditor.getState().drafts[key] !== undefined) {
          setGone(true);
          return;
        }
        toast.error("Cannot read the file", { description: String(error) });
        setView({ kind: "problem", problem: "unreadable", size: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision, reread, key, hostId]);

  function save(text: string, recreate = false): void {
    const write = async () => {
      // Read once its turn comes: an earlier save moves what this one starts from, or leaves it nothing to do.
      const { drafts, bases } = useEditor.getState();
      if (drafts[key] === undefined) return false;
      await api.writeFile(path, text, hostId, recreate ? null : bases[key]);
      return true;
    };
    const work = (saving.get(key) ?? Promise.resolve())
      .then(write)
      .then((written) => {
        if (!written) return;
        setGone(false);
        useEditor.getState().saved(key, text);
        // The saved text is the new baseline, whatever the view held before; a problem view stays put until reread.
        rememberFileView(key, { kind: "ready", text });
        setView((current) => (current.kind === "problem" ? current : { kind: "ready", text }));
      })
      .catch((error: unknown) => {
        // The bar above the editor says what happened once the newer text is here.
        if (error instanceof RpcError && error.code === "conflict") return setReread((current) => current + 1);
        toast.error("Cannot save the file", { description: String(error) });
      })
      .finally(() => {
        if (saving.get(key) === work) saving.delete(key);
      });
    saving.set(key, work);
  }

  if (view.kind === "problem") {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-xs text-subtle-foreground">
        {fileProblemMessage(view.problem, view.size)}
      </div>
    );
  }

  // A tab opened again with unsaved text has a draft before the disk answer arrives; show the draft, not a spinner.
  if (view.kind === "loading" && draft === undefined) {
    return <div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Reading file…</div>;
  }

  const baseline = view.kind === "ready" ? view.text : null;
  const text = draft ?? baseline ?? "";
  const conflict = !gone && draft !== undefined && base !== undefined && baseline !== null && baseline !== base && baseline !== draft;

  const editor = (
    <Editor
      key={generation}
      height="100%"
      theme={monacoTheme(mode)}
      path={modelPath(path)}
      defaultValue={text}
      defaultLanguage={language}
      options={EDITOR_OPTIONS}
      loading={<div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Loading editor…</div>}
      onMount={(editor, instance) => {
        editor.addCommand(instance.KeyMod.CtrlCmd | instance.KeyCode.KeyS, () => save(editor.getValue()));
      }}
      onChange={(value) => {
        if (value === undefined) return;
        setDraft(key, value === baseline ? null : value, baseline ?? undefined);
      }}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {gone && draft !== undefined ? (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 bg-inset px-3 py-1.5 text-xs text-foreground">
          <span className="min-w-0 flex-1">This file was deleted while you were editing it.</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setDraft(key, null);
              setReread((current) => current + 1);
            }}
          >
            Discard mine
          </Button>
          <Button size="xs" variant="outline" onClick={() => save(draft, true)}>
            Save it again
          </Button>
        </div>
      ) : null}
      {conflict ? (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 bg-inset px-3 py-1.5 text-xs text-foreground">
          <span className="min-w-0 flex-1">This file changed on disk while you were editing it.</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setDraft(key, null);
              setGeneration((current) => current + 1);
            }}
          >
            Discard mine and reload
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              useEditor.getState().rebase(key, baseline);
              save(draft);
            }}
          >
            Overwrite with mine
          </Button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1">{editor}</div>
    </div>
  );
}
