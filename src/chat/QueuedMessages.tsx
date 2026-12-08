import { Check, Clock, Pencil, X } from "lucide-react";
import { useState } from "react";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";

import { notifyFailure } from "./actions";

/** Messages waiting for the running turn to finish, above the composer: readable, editable, removable. */

function queuedLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim().length > 0) ?? text;
  return line.trim();
}

function QueuedMessageRow({
  threadId,
  message,
}: {
  threadId: string;
  message: QueuedMessage;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const text = draft.trim();
    if (text.length === 0 || text === message.text) {
      setEditing(false);
      setDraft(message.text);
      return;
    }
    setBusy(true);
    try {
      await api.editQueued(threadId, message.id, text);
      setEditing(false);
    } catch (error) {
      notifyFailure("Could not edit the queued message", error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.removeQueued(threadId, message.id);
    } catch (error) {
      notifyFailure("Could not remove the queued message", error);
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-border/70 bg-secondary/60 p-1.5">
        <Textarea
          value={draft}
          autoFocus
          rows={2}
          aria-label="Edit the queued message"
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void save();
            }
            if (event.key === "Escape") {
              setEditing(false);
              setDraft(message.text);
            }
          }}
          className="min-h-8 py-1 text-xs"
        />
        <div className="flex items-center justify-end gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Discard the edit"
            title="Discard the edit"
            onClick={() => {
              setEditing(false);
              setDraft(message.text);
            }}
          >
            <X />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            aria-label="Save the queued message"
            title="Save"
            disabled={busy}
            onClick={() => void save()}
          >
            <Check />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="group/queued flex min-w-0 items-center gap-1.5 rounded-md border border-border/60 bg-secondary/40 px-2 py-1">
      <Clock className="size-3 shrink-0 text-subtle-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {queuedLine(message.text)}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Edit the queued message"
        title="Edit"
        className="text-subtle-foreground opacity-0 transition-opacity group-hover/queued:opacity-100 group-focus-within/queued:opacity-100 focus-visible:opacity-100"
        onClick={() => setEditing(true)}
      >
        <Pencil />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Remove the queued message"
        title="Remove"
        disabled={busy}
        className="text-subtle-foreground opacity-0 transition-opacity group-hover/queued:opacity-100 group-focus-within/queued:opacity-100 focus-visible:opacity-100"
        onClick={() => void remove()}
      >
        <X />
      </Button>
    </div>
  );
}

export function QueuedMessages({
  threadId,
  queued,
}: {
  threadId: string;
  queued: QueuedMessage[];
}) {
  if (queued.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1 px-3" aria-label="Queued messages">
      {queued.map((message) => (
        <QueuedMessageRow key={message.id} threadId={threadId} message={message} />
      ))}
    </div>
  );
}
