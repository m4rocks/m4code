import { MessageSquareQuote } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { quoteMessage } from "../actions";
import { MessageActionButton } from "../parts";

/**
 * A Quote button over text selected in the conversation: the same button an agent message carries, citing just the
 * selection. It follows the selection while the conversation scrolls and leaves once nothing is selected.
 */
export function SelectionQuote({ threadId, container }: { threadId: string; container: RefObject<HTMLElement | null> }) {
  const [at, setAt] = useState<{ top: number; left: number; text: string } | null>(null);

  useEffect(() => {
    const update = () => {
      const root = container.current;
      const selection = document.getSelection();
      if (root === null || selection === null || selection.isCollapsed || selection.rangeCount === 0) {
        setAt(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const text = selection.toString().trim();
      if (text === "" || !root.contains(range.commonAncestorContainer)) {
        setAt(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      // Scrolled out of the conversation: nothing to point at.
      if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
        setAt(null);
        return;
      }
      setAt({ top: Math.max(rect.top, bounds.top), left: rect.left + rect.width / 2, text });
    };
    const root = container.current;
    document.addEventListener("selectionchange", update);
    root?.addEventListener("scroll", update, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", update);
      root?.removeEventListener("scroll", update);
    };
  }, [container]);

  if (at === null) return null;
  return createPortal(
    <div
      className="fixed z-50 -translate-x-1/2 -translate-y-full rounded-md bg-popover p-0.5 shadow-xl ring-1 ring-foreground/10 animate-in fade-in-0 zoom-in-95"
      style={{ top: at.top - 6, left: at.left }}
    >
      <MessageActionButton
        label="Quote in the composer"
        // Keeps the selection: a mousedown here would otherwise clear it before the click.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          quoteMessage(threadId, at.text);
          document.getSelection()?.removeAllRanges();
          setAt(null);
        }}
      >
        <MessageSquareQuote aria-hidden />
      </MessageActionButton>
    </div>,
    document.body,
  );
}
