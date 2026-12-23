import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/** The keys a soft keyboard lacks. A cursor key is named by its final letter, which both of its sequences end in. */
type TerminalKey = { label: string; face: ReactNode } & ({ text: string } | { cursor: "A" | "B" | "C" | "D" });

const ARROW = "size-[16px]";

const KEYS: readonly TerminalKey[] = [
  { label: "Up", face: <ArrowUp aria-hidden className={ARROW} />, cursor: "A" },
  { label: "Down", face: <ArrowDown aria-hidden className={ARROW} />, cursor: "B" },
  { label: "Left", face: <ArrowLeft aria-hidden className={ARROW} />, cursor: "D" },
  { label: "Right", face: <ArrowRight aria-hidden className={ARROW} />, cursor: "C" },
  { label: "Pipe", face: "|", text: "|" },
  { label: "Tilde", face: "~", text: "~" },
];

/** What Ctrl held with `text` types: `c` interrupts, `[` is Escape. Text with no such code passes through. */
export function withCtrl(text: string): string {
  if (text === " ") return "\u0000";
  return /^[a-z@[\\\]^_]$/i.test(text) ? String.fromCharCode(text.toUpperCase().charCodeAt(0) & 0x1f) : text;
}

function Key({ label, pressed, onPress, children }: { label: string; pressed?: boolean; onPress: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      data-touch="off"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onPress}
      className={cn(
        "flex h-10 min-w-0 flex-1 items-center justify-center rounded-md font-mono text-[13px] outline-none active:bg-accent focus-visible:ring-1 focus-visible:ring-ring",
        pressed ? "bg-primary text-primary-foreground" : "bg-secondary text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** The row of keys under a terminal on a touch screen. Ctrl holds until the next key is typed. */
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
  return (
    <div
      role="toolbar"
      aria-label="Terminal keys"
      // The terminal keeps the focus, and so the keyboard stays up between keys.
      onMouseDown={(event) => event.preventDefault()}
      className="flex shrink-0 gap-1 px-1.5 py-1.5"
    >
      <Key label="Escape" onPress={() => onText("\u001b")}>esc</Key>
      <Key label="Tab" onPress={() => onText("\t")}>tab</Key>
      <Key label="Control" pressed={ctrl} onPress={() => onCtrl(!ctrl)}>ctrl</Key>
      {KEYS.map((key) => (
        <Key key={key.label} label={key.label} onPress={() => ("text" in key ? onText(key.text) : onCursor(key.cursor))}>
          {key.face}
        </Key>
      ))}
    </div>
  );
}
