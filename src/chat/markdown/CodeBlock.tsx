/**
 * A command or its output: monospace on the window's own darker surface, with a label row above it. It holds the whole
 * text, since opening the step is asking for it; a long one scrolls inside the block, so it can't bury the conversation.
 */
export function CodeBlock({ label = null, text }: { label?: string | null; text: string }) {
  return (
    <div className="flex flex-col overflow-hidden rounded-md bg-card font-mono text-2sm">
      {label ? (
        <div className="bg-card-header px-2.5 py-1 text-xs text-muted-foreground">
          {label}
        </div>
      ) : null}
      <pre className="scroll-thin max-h-[70vh] overflow-auto px-2.5 py-1.5 font-mono whitespace-pre text-muted-foreground">
        {text.replace(/\n+$/, "")}
      </pre>
    </div>
  );
}
