import { LoadingRows } from "@/ui/loading-rows";
import { Editor } from "@monaco-editor/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";
import { RpcError } from "@/runtime/rpc";
import { useAppStore } from "@/runtime/store";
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

/** The bar over an unsaved edit whose file changed or went away: what happened, and what can stay. */
function Notice({ children, choices }: { children: string; choices: [label: string, choose: () => void][] }) {
  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 bg-inset px-3 py-1.5 text-xs text-foreground">
      <span className="min-w-0 flex-1">{children}</span>
      {choices.map(([label, choose]) => (
        <Button key={label} size="xs" variant="outline" onClick={choose}>
          {label}
        </Button>
      ))}
    </div>
  );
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
  // Subscribe only to whether a draft exists, not its text: Monaco is uncontrolled, so a keystroke must not
  // re-render this tab (and recreate the editor element) on every character. The dirty dot reads the store
  // itself; the current text is read imperatively where a pressed button or the mount actually needs it.
  const hasDraft = useEditor((store) => store.drafts[key] !== undefined);
  const base = useEditor((store) => store.bases[key]);
  const setDraft = useEditor((store) => store.setDraft);
  const currentDraft = () => useEditor.getState().drafts[key];
  const revision = useFileChanged(path, hostId);
  const [reread, setReread] = useState(0);
  /** The file was deleted under an unsaved edit, which stays on screen to be saved again or dropped. */
  const [gone, setGone] = useState(false);
  const language = languageForPath(path);
  // A language server ends with the connection it was started on, so a file still open asks again once it is back.
  const online = useAppStore((app) => hostId == null || app.environments[hostId]?.status === "open");

  useEffect(() => {
    if (root !== null && online) ensureLanguageServer(root, language, hostId);
  }, [root, language, hostId, online]);
  const [view, setView] = useState<View>({ kind: "loading" });
  const previous = useRef<string | null>(null);
  const editorRef = useRef<{ getValue: () => string; getModel: () => { setValue: (v: string) => void } | null } | null>(null);
  const applyingDisk = useRef(false);
  /** Bumped when a save starts or succeeds, so a read that began before it cannot land over the save. */
  const writeEpoch = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const epoch = writeEpoch.current;
    api
      .readFile(path, hostId)
      .then((file) => {
        if (cancelled || writeEpoch.current !== epoch) return;
        setGone(false);
        const problem = fileProblem(file);
        if (problem !== null) {
          previous.current = null;
          setView({ kind: "problem", problem, size: file.size });
          return;
        }
        const nextText = file.text ?? "";
        const unchanged = previous.current === nextText;
        previous.current = nextText;
        // The disk copy always lands in the view, even with an unsaved edit in front of it: the draft is what the
        // reader sees, and the view is the baseline a save leaves behind. Skipping it here used to leave the tab
        // on "Reading file…" forever once the draft was saved away.
        setView({ kind: "ready", text: nextText });
        // Someone else wrote exactly what is unsaved here: there is nothing left to save.
        if (useEditor.getState().drafts[key] === nextText) useEditor.getState().saved(key, nextText);
        // A draft keeps the mounted editor as it is; otherwise update the existing Monaco model in place without remounting.
        if (!unchanged && useEditor.getState().drafts[key] === undefined) {
          const mounted = editorRef.current;
          if (mounted !== null && mounted.getValue() !== nextText) {
            applyingDisk.current = true;
            try {
              mounted.getModel()?.setValue(nextText);
            } finally {
              applyingDisk.current = false;
            }
          }
        }
      })
      .catch((error: unknown) => {
        if (cancelled || writeEpoch.current !== epoch) return;
        if (error instanceof RpcError && error.code === "not_found" && useEditor.getState().drafts[key] !== undefined) {
          setGone(true);
          return;
        }
        // A missing file without a draft keeps its tab and shows the unreadable view instead of vanishing silently.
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
      // Only a save that actually proceeds invalidates reads already on their way.
      writeEpoch.current += 1;
      await api.writeFile(path, text, hostId, recreate ? null : bases[key]);
      return true;
    };
    const work = (saving.get(key) ?? Promise.resolve())
      .then(write)
      .then((written) => {
        if (!written) return;
        writeEpoch.current += 1;
        setGone(false);
        useEditor.getState().saved(key, text);
        // The saved text is the new baseline, whatever the view held before; a problem view stays put until reread.
        previous.current = text;
        setView((current) => (current.kind === "problem" ? current : { kind: "ready", text }));
      })
      .catch((error: unknown) => {
        // The bar above the editor says what happened once the newer text is here.
        if (error instanceof RpcError && error.code === "conflict") return setReread((current) => current + 1);
        toast.error("Cannot save the file", { description: String(error) });
        // The write bumped the epoch; re-read so a change that arrived meanwhile is not dropped with the failed save.
        setReread((current) => current + 1);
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
  if (view.kind === "loading" && !hasDraft) {
    return <LoadingRows label="Reading file…" rows={8} />;
  }

  const baseline = view.kind === "ready" ? view.text : null;
  // Only the editor's first value needs the draft text; Monaco owns it from there, and keystrokes update the
  // store without re-rendering this tab. A disk copy equal to the draft clears the draft in the read effect
  // above, so no separate text comparison is needed for the conflict below.
  const text = (hasDraft ? currentDraft() : undefined) ?? baseline ?? "";
  const conflict = !gone && hasDraft && base !== undefined && baseline !== null && baseline !== base;

  const editor = (
    <Editor
      height="100%"
      theme={monacoTheme(mode)}
      path={modelPath(path)}
      defaultValue={text}
      defaultLanguage={language}
      options={EDITOR_OPTIONS}
      loading={<LoadingRows label="Loading editor…" rows={8} />}
      onMount={(editor, instance) => {
        editorRef.current = editor;
        // Go to definition / references can create a Monaco model before the tab opens, and @monaco-editor/react
        // reuses that model without applying defaultValue; sync it to the fresh disk text when there is no draft.
        if (currentDraft() === undefined && editor.getValue() !== text) {
          applyingDisk.current = true;
          try {
            editor.setValue(text);
          } finally {
            applyingDisk.current = false;
          }
        }
        editor.addCommand(instance.KeyMod.CtrlCmd | instance.KeyCode.KeyS, () => save(editor.getValue()));
      }}
      onChange={(value) => {
        if (value === undefined || applyingDisk.current) return;
        setDraft(key, value === baseline ? null : value, baseline ?? undefined);
      }}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {gone && hasDraft ? (
        <Notice
          choices={[
            ["Discard mine", () => {
              setDraft(key, null);
              setReread((current) => current + 1);
            }],
            ["Save it again", () => {
              const textNow = currentDraft();
              if (textNow !== undefined) save(textNow, true);
            }],
          ]}
        >
          This file was deleted while you were editing it.
        </Notice>
      ) : null}
      {conflict ? (
        <Notice
          choices={[
            ["Discard mine and reload", () => {
              setDraft(key, null);
              if (editorRef.current !== null && baseline !== null) {
                applyingDisk.current = true;
                try {
                  editorRef.current.getModel()?.setValue(baseline);
                } finally {
                  applyingDisk.current = false;
                }
              }
            }],
            ["Overwrite with mine", () => {
              useEditor.getState().rebase(key, baseline);
              const textNow = currentDraft();
              if (textNow !== undefined) save(textNow);
            }],
          ]}
        >
          This file changed on disk while you were editing it.
        </Notice>
      ) : null}
      <div className="min-h-0 flex-1">{editor}</div>
    </div>
  );
}
