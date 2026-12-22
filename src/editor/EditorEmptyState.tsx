import { FileText } from "lucide-react";

import { runCommand } from "@/shell/commands/registry";
import { formatShortcut } from "@/shell/commands/keybindings";
import { Button } from "@/ui/button";

/** The pane with nothing in it: the one thing to do is find a file. */
export function EditorEmptyState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <FileText aria-hidden className="size-5 text-subtle-foreground" />
      <p className="text-xs text-subtle-foreground">Pick a file from the tree, or press {formatShortcut("mod+p")} to find one</p>
      <Button variant="secondary" size="sm" onClick={() => runCommand("editor.quickOpen")}>
        Open a file
      </Button>
    </div>
  );
}
