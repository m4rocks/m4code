import { X } from "lucide-react";
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";
import { haptic } from "@/lib/haptics";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/ui/dialog";

const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
/** How far a picture at its own size is pulled down before letting go closes it. */
const DISMISS_PX = 120;

interface View {
  scale: number;
  x: number;
  y: number;
}

const FIT: View = { scale: 1, x: 0, y: 0 };

/**
 * A picture at full size: in a lightbox at a desk, and on a phone filling the screen on black, where two fingers zoom
 * it, one finger moves it once zoomed or pulls it down to close it, and a double tap zooms in on that spot and back.
 */
export function ImageViewer({
  src,
  alt,
  open,
  onOpenChange,
  className,
  imageClassName,
}: {
  src: string;
  alt: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The lightbox at a desk. */
  className?: string;
  imageClassName?: string;
}) {
  const narrow = useNarrow();
  if (!narrow) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className={className}>
          <DialogTitle className="sr-only">{alt || "Image"}</DialogTitle>
          <img src={src} alt={alt} className={imageClassName} draggable={false} />
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        mobileDrawer={false}
        showCloseButton={false}
        className="top-0 left-0 block h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
      >
        <DialogTitle className="sr-only">{alt || "Image"}</DialogTitle>
        <ZoomableImage src={src} alt={alt} onDismiss={() => onOpenChange(false)} />
        <button
          type="button"
          aria-label="Close"
          onClick={() => onOpenChange(false)}
          className="absolute top-[max(0.75rem,env(safe-area-inset-top))] right-3 grid size-10 place-items-center rounded-full bg-white/15 text-white"
        >
          <X className="size-5" />
        </button>
      </DialogContent>
    </Dialog>
  );
}

function ZoomableImage({ src, alt, onDismiss }: { src: string; alt: string; onDismiss: () => void }) {
  const [view, setView] = useState<View>(FIT);
  const [easing, setEasing] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  /** Where the current gesture began: the view then, and the one or two fingers it began with. */
  const start = useRef<{ view: View; x: number; y: number; distance: number } | null>(null);
  const lastTap = useRef(0);
  const moved = useRef(false);

  const centre = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const fingers = () => [...pointers.current.values()];
  const begin = (current: View) => {
    const [a, b] = fingers();
    if (a === undefined) {
      start.current = null;
      return;
    }
    const mid = b === undefined ? a : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    start.current = { view: current, x: mid.x, y: mid.y, distance: b === undefined ? 0 : Math.hypot(a.x - b.x, a.y - b.y) };
  };

  // A picture smaller than the screen at rest; one zoomed past it stays where it was left.
  const settle = (next: View) => {
    setEasing(true);
    setView(next.scale <= 1 ? FIT : next);
  };

  const pulled = view.scale === 1 ? Math.max(0, view.y) : 0;

  return (
    <div
      className="absolute inset-0 flex touch-none items-center justify-center overflow-hidden select-none"
      style={{ backgroundColor: `rgb(0 0 0 / ${1 - Math.min(pulled / (DISMISS_PX * 3), 0.6)})` }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        moved.current = false;
        setEasing(false);
        begin(view);
      }}
      onPointerMove={(event) => {
        if (!pointers.current.has(event.pointerId)) return;
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const from = start.current;
        if (from === null) return;
        const [a, b] = fingers();
        if (a === undefined) return;
        if (b !== undefined && from.distance > 0) {
          // Two fingers: scale about their midpoint, keeping the spot under it under it.
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const scale = Math.min(MAX_SCALE, Math.max(0.6, (from.view.scale * Math.hypot(a.x - b.x, a.y - b.y)) / from.distance));
          const c = centre(event);
          const spotX = (from.x - c.x - from.view.x) / from.view.scale;
          const spotY = (from.y - c.y - from.view.y) / from.view.scale;
          moved.current = true;
          setView({ scale, x: mid.x - c.x - scale * spotX, y: mid.y - c.y - scale * spotY });
          return;
        }
        const dx = a.x - from.x;
        const dy = a.y - from.y;
        if (Math.hypot(dx, dy) > 6) moved.current = true;
        // One finger moves a zoomed picture, or pulls one at its own size down to close it.
        if (from.view.scale > 1) setView({ ...from.view, x: from.view.x + dx, y: from.view.y + dy });
        else setView({ scale: 1, x: 0, y: Math.max(0, dy) });
      }}
      onPointerUp={(event) => {
        pointers.current.delete(event.pointerId);
        if (pointers.current.size > 0) {
          // One of two fingers lifted: the other carries on from here.
          begin(view);
          return;
        }
        start.current = null;
        if (view.scale === 1 && view.y > DISMISS_PX) {
          haptic("light");
          onDismiss();
          return;
        }
        if (!moved.current) {
          const now = performance.now();
          if (now - lastTap.current < 300) {
            lastTap.current = 0;
            const c = centre(event);
            settle(
              view.scale > 1
                ? FIT
                : {
                    scale: DOUBLE_TAP_SCALE,
                    x: -(event.clientX - c.x) * (DOUBLE_TAP_SCALE - 1),
                    y: -(event.clientY - c.y) * (DOUBLE_TAP_SCALE - 1),
                  },
            );
            return;
          }
          lastTap.current = now;
        }
        settle(view);
      }}
      onPointerCancel={(event) => {
        pointers.current.delete(event.pointerId);
        start.current = null;
        settle(view);
      }}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        className={cn("max-h-full max-w-full object-contain", easing && "transition-transform duration-200 ease-out")}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        onTransitionEnd={() => setEasing(false)}
      />
    </div>
  );
}
