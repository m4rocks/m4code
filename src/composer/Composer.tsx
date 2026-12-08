/**
 * The message box. With a `threadId` it sends to that session (or queues/steers while it works); with `null` it
 * starts a new session in the chosen project and reports the new id through `onCreated`.
 */
export function Composer({ threadId }: { threadId: string | null; onCreated?: (id: string) => void }) {
  return <div className="p-3 text-xs text-subtle-foreground">Composer {threadId ?? "new"}</div>;
}
