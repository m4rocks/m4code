import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, Lock } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

/** The keys a soft keyboard lacks. A cursor key is named by its final letter, which both of its sequences end in. */
type TerminalKey = { label: string; face: ReactNode } & ({ text: string } | { cursor: "A" | "B" | "C" | "D" });

const ARROW = "size-4";

const KEYS: readonly TerminalKey[] = [
  { label: "Up", face: <ArrowUp aria-hidden className={ARROW} />, cursor: "A" },
  { label: "Down", face: <ArrowDown aria-hidden className={ARROW} />, cursor: "B" },
  { label: "Left", face: <ArrowLeft aria-hidden className={ARROW} />, cursor: "D" },
  { label: "Right", face: <ArrowRight aria-hidden className={ARROW} />, cursor: "C" },
  { label: "Pipe", face: "|", text: "|" },
  { label: "Tilde", face: "~", text: "~" },
];

/** The Ctrl combos behind the chevron, named by the letter Ctrl is held with: `withCtrl` types each one's byte. */
const CTRL_COMBOS: readonly string[] = ["c", "d", "z", "l", "r", "w", "u"];

/** Navigation keys a soft keyboard lacks, as the sequences a terminal expects. */
const NAV_KEYS: readonly { label: string; face: string; text: string }[] = [
  { label: "Home", face: "home", text: "\u001b[H" },
  { label: "End", face: "end", text: "\u001b[F" },
  { label: "PgUp", face: "pgup", text: "\u001b[5~" },
  { label: "PgDn", face: "pgdn", text: "\u001b[6~" },
];

/** What Ctrl held with `text` types: `c` interrupts, `[` is Escape. Text with no such code passes through. */
export function withCtrl(text: string): string {
  if (text === " ") return "\u0000";
  return /^[a-z@[\\\]^_]$/i.test(text) ? String.fromCharCode(text.toUpperCase().charCodeAt(0) & 0x1f) : text;
}

function Key({ label, pressed, expanded, onPress, className, children }: {
  label: string;
  pressed?: boolean;
  expanded?: boolean;
  onPress: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-touch="off"
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      onClick={onPress}
      className={cn(
        "flex h-10 min-w-0 flex-1 items-center justify-center rounded-md font-mono text-2sm outline-none active:bg-accent focus-visible:ring-1 focus-visible:ring-ring",
        pressed ? "bg-primary text-primary-foreground" : "bg-secondary text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}

/**
 * The rows of keys under a terminal on a touch screen. Ctrl holds until the next key is typed; the chevron opens a
 * second row of Ctrl combos and navigation keys, whose lock keeps Ctrl held across keys for vim and tmux.
 */
export function TerminalKeys({
  ctrl,
  onCtrl,
  onText,
  onCursor,
}: {
  ctrl: boolean;
  onCtrl: (held: boolean) => void;
  onText: (text: string) => void;
  onCursor: (key: "A" | "B" | "C" | "D") => void;
}) {
  const [more, setMore] = useState(false);
  const [sticky, setSticky] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);

  // A locked Ctrl re-engages after every keystroke: the terminal's own hold is one-shot, cleared by the first key
  // typed. The keystroke lands on the terminal beside this row, so the listener sits on the window, scoped to this
  // row's surface — other terminals stay mounted, invisible, with rows and locks of their own. `input` covers the
  // data a paste or an IME commit types with no keydown at all.
  useEffect(() => {
    if (!sticky) return;
    const surface = rowRef.current?.parentElement;
    if (surface == null) return;
    const reengage = (event: Event) => {
      if (event.target instanceof Node && !surface.contains(event.target)) return;
      onCtrl(true);
    };
    window.addEventListener("keydown", reengage);
    window.addEventListener("input", reengage);
    return () => {
      window.removeEventListener("keydown", reengage);
      window.removeEventListener("input", reengage);
    };
  }, [sticky, onCtrl]);

  // Types a key — with Ctrl held while the lock is on, whether or not the terminal's one-shot hold is still up — and
  // re-engages the hold that typing clears. `withCtrl` is idempotent, so a hold the terminal still keeps applies no
  // second transform.
  const send = (text: string) => {
    onText(sticky ? withCtrl(text) : text);
    if (sticky) onCtrl(true);
  };

  const sendCursor = (key: "A" | "B" | "C" | "D") => {
    onCursor(key);
    if (sticky) onCtrl(true);
  };

  // Tapping Ctrl drops the lock together with the hold: the lock is the hold, kept.
  const pressCtrl = () => {
    if (sticky) {
      setSticky(false);
      onCtrl(false);
    } else {
      onCtrl(!ctrl);
    }
  };

  const toggleLock = () => {
    const next = !sticky;
    setSticky(next);
    onCtrl(next);
  };

  return (
    <div
      ref={rowRef}
      role="toolbar"
      aria-label="Terminal keys"
      // The terminal keeps the focus, and so the keyboard stays up between keys.
      onMouseDown={(event) => event.preventDefault()}
      className="flex shrink-0 flex-col gap-1 px-1.5 py-1.5"
    >
      <div className="flex gap-1">
        <Key label="Escape" onPress={() => send("\u001b")}>esc</Key>
        <Key label="Tab" onPress={() => send("\t")}>tab</Key>
        <Key label="Control" pressed={ctrl || sticky} onPress={pressCtrl}>ctrl</Key>
        {KEYS.map((key) => (
          <Key key={key.label} label={key.label} onPress={() => ("text" in key ? send(key.text) : sendCursor(key.cursor))}>
            {key.face}
          </Key>
        ))}
        <Key label="More terminal keys" expanded={more} onPress={() => setMore((open) => !open)} className="w-10 flex-none">
          <ChevronDown aria-hidden className={cn(ARROW, "transition-transform", more && "rotate-180")} />
        </Key>
      </div>
      {more ? (
        <>
          <div className="flex gap-1">
            {CTRL_COMBOS.map((letter) => (
              <Key key={letter} label={`Ctrl+${letter.toUpperCase()}`} onPress={() => send(withCtrl(letter))}>
                ^{letter.toUpperCase()}
              </Key>
            ))}
          </div>
          <div className="flex gap-1">
            {NAV_KEYS.map((key) => (
              <Key key={key.label} label={key.label} onPress={() => send(key.text)}>
                {key.face}
              </Key>
            ))}
            <Key label="Ctrl lock" pressed={sticky} onPress={toggleLock}>
              <Lock aria-hidden className={ARROW} />
            </Key>
          </div>
        </>
      ) : null}
    </div>
  );
}
