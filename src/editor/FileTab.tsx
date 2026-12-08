import { Editor } from "@monaco-editor/react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";

import { fileProblem, fileProblemMessage, languageForPath, type FileProblem } from "./editor.logic";
import { useEditor } from "./editorStore";
import { EDITOR_OPTIONS, monacoTheme } from "./monacoSetup";
import { useFileChanged } from "./useFileChanged";
import { useResolvedTheme } from "./useResolvedTheme";

type View =
  | { kind: "loading" }
  | { kind: "problem"; problem: FileProblem; size: number }
  | { kind: "ready"; text: string };

/**
 * One file in the editor: Monaco on the host's copy of it. Mod+S writes it back; the dirty dot in the tab bar comes
 * from the store, so an unsaved edit survives a look at another tab. A file the host says is binary or enormous
 * shows a sentence instead of the editor.
 */
export function FileTab({ path }: { path: string }) {
  const mode = useResolvedTheme();
  const draft = useEditor((store) => store.drafts[path]);
  const setDraft = useEditor((store) => store.setDraft);
  const revision = useFileChanged(path);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .readFile(path)
      .then((file) => {
        if (cancelled) return;
        const problem = fileProblem(file);
        if (problem !== null) {
          setView({ kind: "problem", problem, size: file.size });
          return;
        }
        // The disk copy always lands in the view, even with an unsaved edit in front of it: the draft is what the
        // reader sees, and the view is the baseline a save leaves behind. Skipping it here used to leave the tab
        // on "Reading file…" forever once the draft was saved away.
        setView({ kind: "ready", text: file.text ?? "" });
        // A draft keeps the mounted editor as it is, so a refresh under it does not throw the cursor away.
        if (useEditor.getState().drafts[path] === undefined) setGeneration((current) => current + 1);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        toast.error("Cannot read the file", { description: String(error) });
        setView({ kind: "problem", problem: "unreadable", size: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision]);

  function save(text: string): void {
    api
      .writeFile(path, text)
      .then(() => {
        setDraft(path, null);
        // The saved text is the new baseline, whatever the view held before; a problem view stays put until reread.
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
      defaultValue={text}
      defaultLanguage={languageForPath(path)}
      options={EDITOR_OPTIONS}
      loading={<div className="flex h-full items-center justify-center text-xs text-subtle-foreground">Loading editor…</div>}
      onMount={(editor, instance) => {
        editor.addCommand(instance.KeyMod.CtrlCmd | instance.KeyCode.KeyS, () => save(editor.getValue()));
      }}
      onChange={(value) => {
        if (value === undefined) return;
        setDraft(path, value === baseline ? null : value);
      }}
    />
  );
}
