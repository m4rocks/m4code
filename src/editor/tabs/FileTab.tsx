import { Editor } from "@monaco-editor/react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";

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

/**
 * One file in the editor: Monaco on the host's copy of it. Mod+S writes it back; the dirty dot in the tab bar comes
 * from the store, so an unsaved edit survives a look at another tab. A file the host says is binary or enormous
 * shows a sentence instead of the editor.
 */
export function FileTab({ tab, root }: { tab: Extract<EditorTab, { kind: "file" }>; root: string | null }) {
  const { path, hostId } = tab;
  const key = tabKey(tab);
  const mode = useThemeMode();
  const draft = useEditor((store) => store.drafts[key]);
  const setDraft = useEditor((store) => store.setDraft);
  const revision = useFileChanged(path);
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
        // A draft keeps the mounted editor as it is, and an unchanged SWR revalidation does not remount Monaco.
        if (!unchanged && useEditor.getState().drafts[key] === undefined) {
          setGeneration((current) => current + 1);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        toast.error("Cannot read the file", { description: String(error) });
        setView({ kind: "problem", problem: "unreadable", size: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision, key, hostId]);

  function save(text: string): void {
    api
      .writeFile(path, text, hostId)
      .then(() => {
        useEditor.getState().saved(key, text);
        // The saved text is the new baseline, whatever the view held before; a problem view stays put until reread.
        rememberFileView(key, { kind: "ready", text });
        setView((current) => (current.kind === "problem" ? current : { kind: "ready", text }));
      })
      .catch((error: unknown) => {
        toast.error("Cannot save the file", { description: String(error) });
      });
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

  return (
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
        setDraft(key, value === baseline ? null : value);
      }}
    />
  );
}
