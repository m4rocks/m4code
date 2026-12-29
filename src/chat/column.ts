/**
 * The conversation's column, and how far it stands from the pane's edges: the messages, the queue, the suggestions and
 * the message box share them, so every edge lines up at any width.
 */
export const COLUMN = "mx-auto w-full max-w-3xl";

/** Around the message box and what docks on it. On a phone the box stands wider than the text, whose edge is the box's own text. */
export const GUTTER = "px-3 md:px-5";

/** The same edges inside the timeline, whose scroller keeps 10px on both sides for its scrollbar (`both-edges`). */
export const SCROLLED_GUTTER = "px-6 md:px-2.5 md:pointer-coarse:px-5";

/** The same edges over the timeline, outside its scroller. */
export const TEXT_GUTTER = "px-6 md:px-5";
