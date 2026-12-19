import { CornerDownRight } from "lucide-react";
import { useState } from "react";

import { api } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";

import { continueFreshThread, notifyFailure } from "../actions";
import type { Suggestion } from "../markdown/suggestions.logic";

/**
 * Native follow-up suggestion chips docked directly above the composer when the latest assistant reply offers
 * optional next steps. Clicking a chip sends its prompt immediately and disappears as soon as the next turn starts.
 */
export function SuggestionsDock({
  threadId,
  suggestions,
}: {
  threadId: string;
  suggestions: readonly Suggestion[];
}) {
  const [sending, setSending] = useState(false);

  if (suggestions.length === 0) return null;

  const send = async (suggestion: Suggestion) => {
    if (sending) return;
    setSending(true);
    if (suggestion.action === "fresh") {
      // On success the selection moves to the new session; on failure the chips come back.
      await continueFreshThread(threadId);
      setSending(false);
      return;
    }
    const pendingId = usePendingSends.getState().add({
      threadId,
      text: suggestion.text,
      after: useAppStore.getState().details[threadId]?.entries.length ?? 0,
    });
    try {
      await api.sendMessage({
        threadId,
        text: suggestion.text,
        attachments: [],
        steer: false,
      });
    } catch (error) {
      usePendingSends.getState().remove(threadId, [pendingId]);
      notifyFailure("Could not send suggestion", error);
      setSending(false);
    }
  };

  return (
    <div
      role="region"
      aria-label="Suggested follow-ups"
      className="flex flex-nowrap items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1"
    >
      {suggestions.map((suggestion) => (
        <button
          key={`${suggestion.label}\u0000${suggestion.text}`}
          type="button"
          disabled={sending}
          title={suggestion.text !== suggestion.label ? suggestion.text : undefined}
          onClick={() => void send(suggestion)}
          className="group inline-flex max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 py-1 text-left text-[12.5px] font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:border-ring/60 hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        >
          <CornerDownRight
            aria-hidden
            className="size-3 shrink-0 text-subtle-foreground transition-colors group-hover:text-foreground"
          />
          <span className="truncate">{suggestion.label}</span>
        </button>
      ))}
    </div>
  );
}
