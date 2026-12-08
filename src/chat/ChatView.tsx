/** One session: header, timeline and composer. */
export function ChatView({ threadId }: { threadId: string }) {
  return <div className="p-6 text-sm text-muted-foreground">Session {threadId}</div>;
}
