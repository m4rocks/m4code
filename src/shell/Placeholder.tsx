/** A slot that another agent will fill: the editor pane and the terminal, for now. */
export function PanelPlaceholder({ title, note }: { title: string; note: string }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-9 shrink-0 items-center px-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">{title}</h2>
      </header>
      <div className="grid flex-1 place-items-center px-3 pb-3 text-xs text-subtle-foreground">{note}</div>
    </div>
  );
}
