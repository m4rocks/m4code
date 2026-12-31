import { MessageSquareQuote } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { quoteMessage } from "../actions";
import { MessageActionButton } from "../parts";

/**
 * A Quote button over text selected in the conversation: the same button an agent message carries, citing just the
 * selection. It follows the selection while the conversation scrolls and leaves once nothing is selected.
 */
export function SelectionQuote({ threadId, container }: { threadId: string; container: RefObject<HTMLElement | null> }) {
  const [text, setText] = useState<string | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const at = useRef<{ top: number; left: number } | null>(null);
  const shown = useRef<string | null>(null);

  // The place is written to the element itself, so following a scroll costs no render; only the words, which are
  // what the button quotes, are state. A transform would fight the entrance's zoom, which animates the same property.
  const place = useCallback((element: HTMLDivElement | null) => {
    if (element === null || at.current === null) return;
    element.style.top = `${at.current.top - 6}px`;
    element.style.left = `${at.current.left}px`;
  }, []);
  const hold = useCallback((element: HTMLDivElement | null) => {
    box.current = element;
    place(element);
  }, [place]);

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const clear = () => {
        at.current = null;
        if (shown.current !== null) {
          shown.current = null;
          setText(null);
        }
      };
      const root = container.current;
      const selection = document.getSelection();
      if (root === null || selection === null || selection.isCollapsed || selection.rangeCount === 0) {
        clear();
        return;
      }
      const range = selection.getRangeAt(0);
      const words = selection.toString().trim();
      if (words === "" || !root.contains(range.commonAncestorContainer)) {
        clear();
        return;
      }
      const rect = range.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      // Scrolled out of the conversation: nothing to point at.
      if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
        clear();
        return;
      }
      const next = { top: Math.max(rect.top, bounds.top), left: rect.left + rect.width / 2 };
      if (shown.current === words && at.current?.top === next.top && at.current.left === next.left) return;
      at.current = next;
      place(box.current);
      if (shown.current !== words) {
        shown.current = words;
        setText(words);
      }
    };
    // One reading a frame, however many scroll or selection turns the frame held.
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(update);
    };
    const root = container.current;
    document.addEventListener("selectionchange", schedule);
    root?.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", schedule);
      root?.removeEventListener("scroll", schedule);
    };
  }, [container, place]);

  if (text === null) return null;
  return createPortal(
    <div
      ref={hold}
      className="fixed z-50 -translate-x-1/2 -translate-y-full rounded-md bg-popover p-0.5 shadow-xl ring-1 ring-foreground/10 animate-in fade-in-0 zoom-in-95"
    >
      <MessageActionButton
        label="Quote in the composer"
        // Keeps the selection: a mousedown here would otherwise clear it before the click.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          quoteMessage(threadId, text);
          document.getSelection()?.removeAllRanges();
          shown.current = null;
          at.current = null;
          setText(null);
        }}
      >
        <MessageSquareQuote aria-hidden />
      </MessageActionButton>
    </div>,
    document.body,
  );
}
