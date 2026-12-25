/** Where the window was, kept between runs, and taken over once from Tauri's `.window-state.json`. */

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WindowState {
  /** Null lets the system place the window. */
  readonly position: { readonly x: number; readonly y: number } | null;
  readonly width: number;
  readonly height: number;
  readonly maximized: boolean;
  readonly fullscreen: boolean;
}

export const DEFAULT_SIZE = { width: 1280, height: 820 };
export const MIN_SIZE = { width: 640, height: 420 };
export const DEFAULT_STATE: WindowState = { position: null, ...DEFAULT_SIZE, maximized: false, fullscreen: false };

type Unknown = Readonly<Record<string, unknown>>;

const object = (value: unknown): Unknown | null => (typeof value === "object" && value !== null ? (value as Unknown) : null);
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function parse(text: string): Unknown | null {
  try {
    return object(JSON.parse(text));
  } catch {
    return null;
  }
}

function stateFrom(saved: Unknown, x: unknown, y: unknown): WindowState | null {
  const [width, height] = [number(saved["width"]), number(saved["height"])];
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  const [left, top] = [number(x), number(y)];
  return {
    position: left === null || top === null ? null : { x: left, y: top },
    width,
    height,
    maximized: saved["maximized"] === true,
    fullscreen: saved["fullscreen"] === true,
  };
}

/** The state this app saved, or null when the file is missing or broken. */
export function readWindowState(text: string): WindowState | null {
  const saved = parse(text);
  if (saved === null) return null;
  const position = object(saved["position"]);
  return stateFrom(saved, position?.["x"], position?.["y"]);
}

/**
 * The main window in Tauri's file, in physical pixels. A maximized window's `x` and `y` are its monitor's corner, so it
 * is placed where it was before it was maximized. Whether it was visible is not kept: a window closed to the tray would
 * otherwise start hidden.
 */
export function readTauriState(text: string): WindowState | null {
  const main = object(parse(text)?.["main"]);
  if (main === null) return null;
  const maximized = main["maximized"] === true;
  return stateFrom(main, main[maximized ? "prev_x" : "x"], main[maximized ? "prev_y" : "y"]);
}

/** Tauri's physical pixels as Electron's device independent ones. */
export function scaled(state: WindowState, toDip: (rect: Rect) => Rect): WindowState {
  const at = state.position ?? { x: 0, y: 0 };
  const rect = toDip({ ...at, width: state.width, height: state.height });
  return {
    ...state,
    position: state.position === null ? null : { x: rect.x, y: rect.y },
    width: rect.width,
    height: rect.height,
  };
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** A position on a monitor that is gone is dropped, so the window never opens where it cannot be reached. */
export function onScreen(state: WindowState, displays: readonly Rect[]): WindowState {
  const width = Math.max(Math.round(state.width), MIN_SIZE.width);
  const height = Math.max(Math.round(state.height), MIN_SIZE.height);
  const position = state.position === null ? null : { x: Math.round(state.position.x), y: Math.round(state.position.y) };
  const seen = position !== null && displays.some((display) => overlaps({ ...position, width, height }, display));
  return { ...state, position: seen ? position : null, width, height };
}
