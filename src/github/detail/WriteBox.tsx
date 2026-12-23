import { useState } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";

/** Ctrl+Enter or Cmd+Enter sends what a field holds. */
export function sendsOnEnter(send: () => void) {
  return (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    send();
  };
}

/** Where a comment is written or edited in place. It keeps the text when `onSend` answers that it did not work. */
export function WriteBox({ label, initial = "", action, onSend, onCancel, className }: {
  label: string;
  initial?: string;
  action: string;
  onSend: (body: string) => Promise<boolean>;
  onCancel: () => void;
  className?: string;
}) {
  const [body, setBody] = useState(initial);
  const [sending, setSending] = useState(false);
  const ready = body.trim() !== "" && body !== initial && !sending;
  const send = async () => {
    if (!ready) return;
    setSending(true);
    if (await onSend(body.trim())) onCancel();
    else setSending(false);
  };
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <Textarea
        autoFocus
        aria-label={label}
        placeholder={label}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={sendsOnEnter(() => void send())}
        className="max-h-[40dvh] min-h-20"
      />
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={sending}>Cancel</Button>
        <Button size="sm" onClick={() => void send()} disabled={!ready}>{action}</Button>
      </div>
    </div>
  );
}
