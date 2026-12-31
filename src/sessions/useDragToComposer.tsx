import type { Modifier } from "@dnd-kit/core";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { InlineBadge, SessionIcon } from "@/components/InlineBadge";
import { useComposerDraft } from "@/composer/composerDraft";
import { useAppStore } from "@/runtime/store";

// Escape during a drag only drops the drag: it must not also decline a request or stop a turn. Listening from the
// time this is imported puts it ahead of the listeners that would, which all pass over a key already claimed.
let carrying = false;
window.addEventListener("keydown", (event) => {
  if (carrying && event.key === "Escape") event.preventDefault();
}, true);

/**
 * Carries a dragged session row out of the list and over a message box, which takes it as a reference. The list's own
 * drag stays in charge: once the pointer is beside the list the row goes back to its place, a chip follows the
 * pointer, and letting go moves nothing in the list.
 */
export function useDragToComposer(list: RefObject<HTMLElement | null>) {
  /** The title on the chip while the pointer is beside the list. Where it is changes on every move, so not as state. */
  const [chip, setChip] = useState<string | null>(null);
  const [carriedId, setCarriedId] = useState<string | null>(null);
  const harness = useAppStore((state) => (carriedId === null ? undefined : state.threads[carriedId]?.harness));
  const node = useRef<HTMLDivElement | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const place = useCallback(() => {
    if (node.current) node.current.style.translate = `${pointer.current.x + 12}px ${pointer.current.y + 8}px`;
  }, []);
  const hold = useCallback((element: HTMLDivElement | null) => {
    node.current = element;
    place();
  }, [place]);
  const outside = useRef(false);
  const stop = useRef<(() => void) | null>(null);

  const end = useCallback(() => {
    const left = outside.current;
    const target = useComposerDraft.getState().dropTarget;
    stop.current?.();
    stop.current = null;
    outside.current = false;
    carrying = false;
    useComposerDraft.getState().setDropTarget(null);
    setChip(null);
    setCarriedId(null);
    return { left, target };
  }, []);

  const start = useCallback((id: string, title: string) => {
    stop.current?.();
    carrying = true;
    setCarriedId(id);
    // The list's place for the whole drag, read once: a rect per move forced a layout a frame.
    const box = list.current?.getBoundingClientRect() ?? null;
    let frame = 0;
    let latest: { x: number; y: number } | null = null;
    const apply = (x: number, y: number) => {
      const rect = box ?? list.current?.getBoundingClientRect();
      outside.current = rect !== undefined && rect !== null && (x < rect.left || x > rect.right);
      const under = outside.current ? document.elementFromPoint(x, y)?.closest("[data-composer-key]") : null;
      const key = under?.getAttribute("data-composer-key") ?? null;
      // A session's own box has nothing to gain from naming it.
      const target = key === id ? null : key;
      if (target !== useComposerDraft.getState().dropTarget) useComposerDraft.getState().setDropTarget(target);
      pointer.current = { x, y };
      place();
      setChip(outside.current ? title : null);
    };
    const move = (event: PointerEvent) => {
      latest = { x: event.clientX, y: event.clientY };
      // The release settles at once, ahead of the drag's own ending; moves between frames share one.
      if (event.type === "pointerup") {
        cancelAnimationFrame(frame);
        frame = 0;
        apply(latest.x, latest.y);
        return;
      }
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (latest !== null) apply(latest.x, latest.y);
      });
    };
    // Ahead of the drag's own listener, so the move that leaves the list already finds the row back in its place.
    // The release too: a flick can leave the list on the very move that started the drag.
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", move, true);
    stop.current = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", move, true);
    };
  }, [list, place]);

  // Only a drag of this list's own: a phone can have a second list, which must not end it by going away.
  useEffect(() => () => {
    if (stop.current) end();
  }, [end]);

  const stay = useCallback<Modifier>(({ transform }) => (outside.current ? { ...transform, x: 0, y: 0 } : transform), []);

  const preview = chip === null ? null : createPortal(
    <div ref={hold} aria-hidden className="pointer-events-none fixed top-0 left-0 z-50 rounded-md border border-border bg-popover px-2 py-1 text-sm shadow-lg">
      <InlineBadge
        icon={<SessionIcon harness={harness} size={14} />}
        label={chip}
        title={chip}
      />
    </div>,
    document.body,
  );

  return { start, end, stay, preview };
}
