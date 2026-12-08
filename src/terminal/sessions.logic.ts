/**
 * How a host `terminal` event reaches the xterm instance that shows it. The host addresses output by terminal id,
 * while the pane only knows which ids it has mounted: output that arrives while no instance is attached (the tab
 * is not drawn yet) is kept as a short tail and written when one attaches.
 *
 * Only the ids this client opened are kept at all. The host streams every terminal it has — a second window's, a
 * shell from a closed tab — and buffering those would hold 64 KB per id nobody will ever draw.
 */

export interface TerminalSink {
  write(data: string): void;
}

/** Characters kept for a terminal with no attached instance; enough for a tab that is still opening, not a scrollback. */
export const MAX_PENDING = 64_000;

const sinks = new Map<string, TerminalSink>();
const pending = new Map<string, string>();
/** Ids `terminal.open` answered with, so their output is buffered until an instance claims it. */
const opened = new Set<string>();

/** Records a terminal this client opened, before anything is attached to show it. */
export function noteOpen(hostId: string): void {
  opened.add(hostId);
}

/** Attaches the instance that shows `hostId`'s output, flushing anything that already arrived. Returns the detach. */
export function registerSink(hostId: string, sink: TerminalSink): () => void {
  opened.add(hostId);
  sinks.set(hostId, sink);
  const buffered = pending.get(hostId);
  pending.delete(hostId);
  if (buffered !== undefined) sink.write(buffered);
  return () => {
    if (sinks.get(hostId) === sink) sinks.delete(hostId);
  };
}

/** One chunk of output, from a `terminal` event. */
export function receiveOutput(hostId: string, data: string): void {
  const sink = sinks.get(hostId);
  if (sink !== undefined) {
    sink.write(data);
    return;
  }
  if (!opened.has(hostId)) return;
  const buffered = (pending.get(hostId) ?? "") + data;
  pending.set(
    hostId,
    buffered.length > MAX_PENDING ? buffered.slice(buffered.length - MAX_PENDING) : buffered,
  );
}

/** What a `terminalExit` event prints where the shell was. */
export function exitNotice(code: number | null | "disconnected"): string {
  const reason =
    code === "disconnected"
      ? "the connection to the host dropped, which closed this shell"
      : code === null
        ? "the shell ended"
        : `the shell exited with code ${code}`;
  return `\r\n[${reason}]\r\n`;
}

/**
 * The `terminalExit` event, or a dropped connection (the host closes a socket's shells with it): the notice where the
 * shell was, and no buffered output kept for it.
 */
export function receiveExit(hostId: string, code: number | null | "disconnected"): void {
  const notice = exitNotice(code);
  const sink = sinks.get(hostId);
  pending.delete(hostId);
  if (sink !== undefined) sink.write(notice);
}

/** Output kept for a terminal with no instance, for tests and for a tab that closed before it attached. */
export function pendingOutput(hostId: string): string | null {
  return pending.get(hostId) ?? null;
}

/** Drops everything known about a terminal id. */
export function forgetTerminal(hostId: string): void {
  sinks.delete(hostId);
  pending.delete(hostId);
  opened.delete(hostId);
}
