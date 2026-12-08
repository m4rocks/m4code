/** The chat slot before a session is open: a serif question and one line of help. */
export function EmptyState() {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-6 text-center">
      <h1 className="font-serif text-2xl text-foreground">What should we build?</h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        Start a session, or pick one up from the list.
      </p>
    </div>
  );
}
