import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import type { IPty } from "node-pty";

import type { Event } from "@/protocol/Event";
import type { TerminalInfo } from "@/protocol/TerminalInfo";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { childEnv, run } from "../platform/command.ts";
import { loginPathEnv, which } from "../platform/find.ts";
import { defaultShell } from "../platform/shell.ts";
import type { Client } from "../server/client.ts";
import * as d from "../store/decode.ts";
import type { SavedTerminal } from "../store/terminals.ts";
import type { Area } from "../rpc/dispatch.ts";
import { read } from "../rpc/params.ts";

export type TerminalEvent = Extract<Event, { type: "terminal" | "terminalExit" }>;

export interface TerminalNeeds {
  readonly allows: (path: string) => boolean;
  readonly shell: () => string | null;
  /** Done once the event is on its way to the client, so a slow one holds the program back. */
  readonly publish: (event: TerminalEvent, connection: string) => Effect.Effect<void>;
  readonly env?: () => NodeJS.ProcessEnv;
  /** How long a detached terminal may run unattached before it is ended. */
  readonly detachedTtlMs?: number;
  /** How long an exited detachable terminal is kept so its owner can still attach and learn its code. */
  readonly exitedRetentionMs?: number;
  /** How much output a terminal keeps for a reattaching owner, in UTF-8 bytes. */
  readonly maxScrollbackBytes?: number;
  /** How many detached terminals one owner may leave behind at once. */
  readonly maxDetachedPerOwner?: number;
  /** How many live terminals the host runs at once. */
  readonly maxTerminals?: number;
  /** Where a stopping host leaves its terminals for the next start; absent means nothing is saved or restored. */
  readonly saved?: SavedTerminalStore | undefined;
  /** Whether the host is shutting down: new openings are refused. */
  readonly closing?: (() => boolean) | undefined;
}

/** The store a stopping host writes its live terminals to, and the next start reads them back from. */
export interface SavedTerminalStore {
  readonly write: (rows: readonly SavedTerminal[]) => void;
  /** Reads every saved terminal; the rows stay until `clear` runs. */
  readonly read: () => SavedTerminal[];
  /** Clears the saved rows, once the restored terminals are known to be served. */
  readonly clear: () => void;
}

export interface Opening {
  readonly cwd: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly cols: number;
  readonly rows: number;
}

/** What `terminal.attach` answers, after the missed output has been sent as `replay` events. */
export interface TerminalAttach {
  readonly id: string;
  readonly seq: number;
  readonly cols: number;
  readonly rows: number;
  readonly exited: boolean;
  readonly code?: number | null;
  readonly truncated: boolean;
  readonly fromSeq: number;
}

export interface OpenCommandOptions {
  /** Whether the terminal survives its socket: interactive ones do, a harness dialog does not. */
  readonly detachable?: boolean;
}

export interface Terminals {
  readonly area: Area;
  readonly hasSessions: () => boolean;
  /** Whether a live terminal cannot be respawned at the next start: a harness dialog, or one still opening. */
  readonly hasUnresumable: () => boolean;
  /** Writes every live detachable terminal to the saved store, if the host has one, freezing them first. */
  readonly snapshot: () => void;
  /** Respawns what a previous stop saved, as detached sessions with their scrollback; each failure is skipped. */
  readonly restoreSaved: Effect.Effect<void>;
  /** Clears the saved rows once the restored terminals are served, so a failed start loses nothing. */
  readonly commitSaved: () => void;
  /** Drops whatever a previous stop saved, without respawning it. */
  readonly discardSaved: () => void;
  /** Ends every terminal attached to, or opened by, this connection, detachable or not. */
  readonly closeOf: (connection: string) => Effect.Effect<void>;
  /** Lets this connection's detachable terminals run on without it; ends its non-detachable ones. */
  readonly detachOf: (connection: string) => Effect.Effect<void>;
  readonly closeAll: Effect.Effect<void>;
  readonly openCommand: (
    client: Client,
    opening: Opening,
    onExit?: (code: number | null) => Effect.Effect<void>,
    options?: OpenCommandOptions,
  ) => Effect.Effect<string, RpcError>;
}

interface CursorState {
  seen: boolean;
  waiting: boolean;
  /** A default answer went to ConPTY, so a report from a client that answered later is dropped. */
  fallback: boolean;
}

interface RingChunk {
  seq: number;
  data: string;
  bytes: number;
}

interface Replay {
  /** Chunks above this are (still) owed to the attacher; advances as they are sent. */
  after: number;
  /** The last seq the attacher had not seen when it asked: chunks above it are live, not replay. */
  target: number;
  readonly dest: string;
  readonly done: Deferred.Deferred<void>;
  readonly exitedBefore: boolean;
}

interface Session {
  readonly id: string;
  /** Who may list, attach to and drive it, whatever socket they happen to be on. */
  readonly ownerKey: string;
  readonly originConnection: string;
  attachedConnection: string | null;
  readonly clientTerminalId: string | null;
  readonly cwd: string;
  cols: number;
  rows: number;
  readonly pty: IPty;
  readonly scope: Scope.Closeable;
  readonly cursor: CursorState;
  readonly detachable: boolean;
  closed: boolean;
  exited: boolean;
  code: number | null;
  exitHandled: boolean;
  exitAnnounced: boolean;
  onExitFired: boolean;
  paused: boolean;
  createdAt: number;
  lastActivityAt: number;
  /** The last chunk seq handed out: every chunk of output takes the next one, starting at 1. */
  seq: number;
  ring: RingChunk[];
  ringBytes: number;
  /** The first kept chunk lost its front to the cap, so a replay from it starts mid-chunk. */
  partialFront: boolean;
  replay: Replay | null;
  dataWake: Deferred.Deferred<void>;
  attachWake: Deferred.Deferred<void>;
  detachTimer: ReturnType<typeof setTimeout> | null;
  tombstoneTimer: ReturnType<typeof setTimeout> | null;
  /** A hard deadline for a restored terminal nobody has attached to, whatever it writes meanwhile. */
  expireAt: number | null;
  expireTimer: ReturnType<typeof setTimeout> | null;
  fiber: Fiber.Fiber<void> | null;
}

const missing = () => refuse("not_found", "No such terminal.");

/**
 * Who a terminal belongs to, across sockets: the origin a proxied call came from, else the device that
 * paired, else the window of this machine. A reconnect is a new socket of the same owner, so its
 * terminals are still its own; another device's are refused as though they were not there.
 */
export const ownerKeyOf = (client: Client): string =>
  client.proxyOrigin ?? `direct:${client.identity.device ?? "local-window"}`;

function folder(needs: TerminalNeeds, raw: string): Effect.Effect<string, RpcError> {
  return Effect.suspend(() => {
    let path: string;
    try {
      path = realpathSync.native(
        process.platform === "win32" ? resolve(raw) : raw.startsWith("/") ? raw : `${process.cwd()}/${raw}`,
      );
      if (!statSync(path).isDirectory()) return refuse("not_found", `${raw} is not a folder.`);
    } catch {
      return refuse("not_found", `${raw} is not a folder.`);
    }
    return needs.allows(path) ? Effect.succeed(path) : refuse("forbidden", "That folder is outside what this host can open.");
  });
}

/** How much may wait for a client before the program is held back, in UTF-16 units. */
const HOLD_BACK = 1024 * 1024;
/** What goes out at once. */
const CHUNK = 64 * 1024;
/** ConPTY's cursor position request, and the default answer when the client does not send one in time. */
const CURSOR_QUERY = "\u001b[6n";
const CURSOR_ANSWER = "\u001b[1;1R";
const CURSOR_WAIT = 500;

/** Output kept per terminal for a reattaching owner, in UTF-8 bytes. */
export const MAX_SCROLLBACK_BYTES = 1024 * 1024;
/** How long a detached terminal may run unattached before the host ends it. */
export const DETACHED_TTL_MS = 30 * 60_000;
/** How long an exited terminal is kept so its owner can attach afterwards and learn its code. */
export const EXITED_RETENTION_MS = 5 * 60_000;
/** Detached terminals one owner may leave behind at once. */
export const MAX_TERMINALS_PER_OWNER = 16;
/** Live terminals the host runs at once. */
export const MAX_TERMINALS = 32;
/** Most encoded scrollback one saved terminal keeps, in JSON characters, and most chunks it keeps. */
const MAX_SAVED_RING_CHARS = 4_000_000;
const MAX_SAVED_RING_CHUNKS = 10_000;
/** Drawn between a restored terminal's old scrollback and its fresh shell: leave any modes a killed program set. */
const RESTORED_RESET = "\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\u001b[?1049l";

/** Length of a cursor position report at the start of `input`, or 0 when it has none. */
function cursorReportLength(input: string): number {
  const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";
  if (!input.startsWith("\u001b[")) return 0;
  let at = 2;
  let start = at;
  while (isDigit(input[at])) at++;
  if (at === start || input[at] !== ";") return 0;
  at++;
  start = at;
  while (isDigit(input[at])) at++;
  if (at === start || input[at] !== "R") return 0;
  return at + 1;
}

/** The next piece to send, never half of a character. */
function firstChunk(text: string): string {
  if (text.length <= CHUNK) return text;
  const last = text.charCodeAt(CHUNK - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? CHUNK - 1 : CHUNK);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The host's terminals. Closing the scope ends every one of them. */
export const createTerminals = (needs: TerminalNeeds): Effect.Effect<Terminals, never, Scope.Scope> =>
  Effect.gen(function* () {
    const parent = yield* Scope.Scope;
    const sessions = new Map<string, Session>();
    /** Openings claimed a slot but have not reached `sessions` yet: the caps count them with the live ones. */
    let openingCount = 0;
    /** Openings claimed that cannot be respawned at the next start, so an update must wait for them. */
    let openingUnresumable = 0;
    /** `terminal.open` calls still spawning, by owner and clientTerminalId, so a concurrent retry joins the one opening. */
    const openingByClient = new Map<string, Deferred.Deferred<Session, RpcError>>();
    const detachedTtlMs = needs.detachedTtlMs ?? DETACHED_TTL_MS;
    const exitedRetentionMs = needs.exitedRetentionMs ?? EXITED_RETENTION_MS;
    const maxScrollbackBytes = needs.maxScrollbackBytes ?? MAX_SCROLLBACK_BYTES;
    const maxDetachedPerOwner = needs.maxDetachedPerOwner ?? MAX_TERMINALS_PER_OWNER;
    const maxTerminals = needs.maxTerminals ?? MAX_TERMINALS;

    const notifyData = (session: Session): void => {
      const wake = session.dataWake;
      session.dataWake = Deferred.makeUnsafe<void>();
      void Deferred.doneUnsafe(wake, Exit.void);
    };
    const notifyAttach = (session: Session): void => {
      const wake = session.attachWake;
      session.attachWake = Deferred.makeUnsafe<void>();
      void Deferred.doneUnsafe(wake, Exit.void);
    };
    const cancelReplay = (session: Session): void => {
      if (session.replay === null) return;
      const replay = session.replay;
      session.replay = null;
      void Deferred.doneUnsafe(replay.done, Exit.void);
    };
    /** A restored terminal that got its owner back lives by the ordinary detach rules from now on. */
    const clearExpiry = (session: Session): void => {
      session.expireAt = null;
      if (session.expireTimer !== null) clearTimeout(session.expireTimer);
      session.expireTimer = null;
    };
    const resumePty = (session: Session): void => {
      if (!session.paused) return;
      session.paused = false;
      try {
        session.pty.resume();
      } catch {
        /* The child may already have gone. */
      }
    };
    const firstSeqOf = (session: Session): number => session.ring[0]?.seq ?? session.seq + 1;
    /** Whether what an attacher asked from is already gone: either dropped whole, or the kept first chunk lost its front. */
    const truncatedFor = (session: Session, after: number): boolean => {
      const first = firstSeqOf(session);
      return after < first - 1 || (session.partialFront && after < first);
    };

    const end = (id: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const session = sessions.get(id);
        if (session === undefined) return Effect.void;
        session.closed = true;
        sessions.delete(id);
        if (session.detachTimer !== null) clearTimeout(session.detachTimer);
        if (session.tombstoneTimer !== null) clearTimeout(session.tombstoneTimer);
        if (session.expireTimer !== null) clearTimeout(session.expireTimer);
        session.detachTimer = null;
        session.tombstoneTimer = null;
        session.expireTimer = null;
        cancelReplay(session);
        notifyAttach(session);
        notifyData(session);
        return session.fiber === null ? Scope.close(session.scope, Exit.void) : Fiber.interrupt(session.fiber);
      });
    const closeAll = Effect.suspend(() => Effect.forEach([...sessions.keys()], end, { discard: true }));
    yield* Scope.addFinalizer(parent, closeAll);

    /** Run an ending later; a timer alone does not keep the host process alive. */
    const runLater = (ms: number, effect: Effect.Effect<void>): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => void Effect.runPromise(effect).catch(() => undefined), ms);
      timer.unref?.();
      return timer;
    };

    /** Counts of live terminals, for the caps an opening is checked against. */
    const liveCount = (): number => [...sessions.values()].filter((s) => !s.exited).length;
    const detachedCountOf = (ownerKey: string): number =>
      [...sessions.values()].filter((s) => s.ownerKey === ownerKey && !s.exited && s.attachedConnection === null).length;

    /**
     * Set (or reset) the reaper for a detached terminal. Driving it while detached pushes the deadline out, and the
     * timer itself rechecks the last activity before ending anything, rescheduling for what is left of the ttl.
     */
    const armDetachTimer = (session: Session, ms: number = detachedTtlMs): void => {
      if (session.detachTimer !== null) clearTimeout(session.detachTimer);
      session.detachTimer = runLater(
        ms,
        Effect.suspend(() => {
          session.detachTimer = null;
          if (session.attachedConnection !== null || session.exited || session.closed) return Effect.void;
          const elapsed = Date.now() - session.lastActivityAt;
          if (elapsed < detachedTtlMs) {
            armDetachTimer(session, detachedTtlMs - elapsed);
            return Effect.void;
          }
          return end(session.id);
        }),
      );
    };

    /** Ends a restored terminal at its hard deadline while nobody has attached, whatever it writes meanwhile. */
    const armExpireTimer = (session: Session): void => {
      if (session.expireTimer !== null) clearTimeout(session.expireTimer);
      session.expireTimer = runLater(
        Math.max(0, (session.expireAt ?? 0) - Date.now()),
        Effect.suspend(() => {
          session.expireTimer = null;
          if (session.attachedConnection !== null || session.exited || session.closed) return Effect.void;
          return end(session.id);
        }),
      );
    };

    /** Evict oldest detached terminals for `ownerKey` whenever disconnecting pushes it over `maxDetachedPerOwner`. */
    const trimDetachedFor = (ownerKey: string): Effect.Effect<void>[] => {
      const detached = [...sessions.values()]
        .filter((s) => s.ownerKey === ownerKey && !s.exited && !s.closed && s.attachedConnection === null)
        .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
      const excess = detached.length - maxDetachedPerOwner;
      if (excess <= 0) return [];
      return detached.slice(0, excess).map((s) => end(s.id));
    };

    /** Let the terminal run on with nobody attached: output keeps flowing into its ring, and a reaper is set. */
    const detachNow = (session: Session): void => {
      if (session.attachedConnection === null || session.closed) return;
      session.attachedConnection = null;
      session.exitAnnounced = false;
      cancelReplay(session);
      resumePty(session);
      notifyAttach(session);
      if (!session.exited) armDetachTimer(session);
    };

    /** Take a socket's place on a terminal without replaying anything: it asks separately for what it missed. */
    const attachQuiet = (session: Session, connection: string): void => {
      if (session.attachedConnection !== connection) session.exitAnnounced = false;
      session.attachedConnection = connection;
      session.lastActivityAt = Date.now();
      if (session.detachTimer !== null) clearTimeout(session.detachTimer);
      session.detachTimer = null;
      clearExpiry(session);
      cancelReplay(session);
      notifyAttach(session);
    };

    /** Attach a socket and queue the chunks past `after` for it, live ones after them. */
    const attachWithReplay = (session: Session, connection: string, after: number): Deferred.Deferred<void> => {
      const changed = session.attachedConnection !== connection;
      session.attachedConnection = connection;
      if (changed || session.exited) session.exitAnnounced = false;
      session.lastActivityAt = Date.now();
      if (session.detachTimer !== null) clearTimeout(session.detachTimer);
      session.detachTimer = null;
      clearExpiry(session);
      cancelReplay(session);
      const done = Deferred.makeUnsafe<void>();
      session.replay = { after, target: session.seq, dest: connection, done, exitedBefore: session.exited };
      notifyAttach(session);
      return done;
    };

    /** Keep a chunk for a later attacher, dropping from the front — whole chunks, or whole characters off the first. */
    const appendRing = (session: Session, seq: number, data: string): void => {
      const bytes = Buffer.byteLength(data);
      session.ring.push({ seq, data, bytes });
      session.ringBytes += bytes;
      while (session.ringBytes > maxScrollbackBytes && session.ring.length > 0) {
        const first = session.ring[0]!;
        const excess = session.ringBytes - maxScrollbackBytes;
        if (first.bytes <= excess) {
          session.ring.shift();
          session.ringBytes -= first.bytes;
          session.partialFront = false;
        } else {
          // Drop at least the excess, rounded up to whole code points so no surrogate is ever halved.
          let units = 0;
          let dropped = 0;
          while (dropped < excess && units < first.data.length) {
            const char = String.fromCodePoint(first.data.codePointAt(units)!);
            units += char.length;
            dropped += Buffer.byteLength(char);
          }
          first.data = first.data.slice(units);
          first.bytes = Buffer.byteLength(first.data);
          session.ringBytes -= dropped;
          if (first.data === "") {
            session.ring.shift();
            session.partialFront = false;
          } else {
            session.partialFront = true;
          }
        }
      }
    };

    /**
     * Send one event to the attached socket, unless the attachment changes under it: then the chunk is
     * already in the ring, and a replay owed to the new socket (or a later one) carries it there.
     */
    const publishRaced = (session: Session, event: TerminalEvent, dest: string): Effect.Effect<"sent" | "abandoned"> =>
      Effect.gen(function* () {
        const wake = session.attachWake;
        return yield* Effect.raceFirst(
          Effect.as(needs.publish(event, dest), "sent" as const),
          Effect.as(Deferred.await(wake), "abandoned" as const),
        );
      });

    interface SpawnOptions {
      readonly onExit?: ((code: number | null) => Effect.Effect<void>) | undefined;
      readonly detachable?: boolean | undefined;
      readonly clientTerminalId?: string | null;
      /** What a restored terminal brings back: its old id, scrollback and seq, so a surface that stayed open reattaches. */
      readonly seed?: SavedSeed | undefined;
    }

    /** What a saved terminal brings back from the store. */
    interface SavedSeed {
      readonly id: string;
      readonly ring: readonly { seq: number; data: string }[];
      readonly seq: number;
      readonly partialFront: boolean;
      readonly createdAt: number;
      readonly lastActivityAt: number;
      /** When an unclaimed restore is ended, whatever it writes. */
      readonly expireAt: number;
    }

    /** Who a terminal opens for: a connected client, or a saved row coming back. */
    interface OpeningWho {
      readonly ownerKey: string;
      readonly originConnection: string;
      readonly attachedConnection: string | null;
      readonly gone?: (() => boolean) | undefined;
    }

    const spawnOpening = (
      who: OpeningWho,
      opening: Opening,
      options: SpawnOptions,
      releaseSlot: () => void,
    ): Effect.Effect<Session, RpcError> =>
      Effect.gen(function* () {
        const ownerKey = who.ownerKey;
        const onExit = options.onExit;
        const detachable = options.detachable ?? true;
        const scope = yield* Scope.fork(parent);
        // A sign-in or an installer needs the user's own PATH, which an app started from the Dock does not have.
        const env = childEnv(needs.env?.() ?? (onExit === undefined ? undefined : yield* loginPathEnv));
        for (const key of Object.keys(env))
          if (/^M4CODE_/i.test(key) || key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
        env["TERM"] = "xterm-256color";
        env["CHERE_INVOKING"] = "1";
        // node-pty only throws for a program it cannot start on Windows: elsewhere the terminal opens and just ends.
        if (process.platform !== "win32") {
          const program = opening.program.includes("/") ? resolve(opening.cwd, opening.program) : opening.program;
          if (which(program, env["PATH"] ?? "/usr/bin:/bin") === null) {
            yield* Scope.close(scope, Exit.void);
            return yield* refuse("failed", `${opening.program} could not be started: no such program.`);
          }
        }
        // PTYs need node-pty's native spawn; all auxiliary processes go through command.ts. Load it when a terminal opens
        // so a host with no terminals never loads the native module at startup.
        const pty = yield* Effect.tryPromise({
          try: async () => {
            const { spawn } = await import("node-pty");
            return spawn(opening.program, [...opening.args], {
              cwd: opening.cwd,
              cols: Math.max(1, opening.cols),
              rows: Math.max(1, opening.rows),
              env,
              name: "xterm-256color",
              // Ask the client terminal for its cursor position at startup, as the Rust host's portable-pty does.
              conptyInheritCursor: true,
            });
          },
          catch: (error) => refuse("failed", `${opening.program} could not be started: ${messageOf(error)}`),
        }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        const id = options.seed?.id ?? v7();
        const seed = options.seed;
        // A saved ring is untrusted input: keep only strictly increasing seqs and trim to the scrollback cap.
        const ring: RingChunk[] = [];
        for (const chunk of seed?.ring ?? []) {
          if (chunk.seq <= (ring.at(-1)?.seq ?? 0)) continue;
          ring.push({ seq: chunk.seq, data: chunk.data, bytes: Buffer.byteLength(chunk.data) });
        }
        let ringBytes = ring.reduce((sum, chunk) => sum + chunk.bytes, 0);
        while (ringBytes > maxScrollbackBytes && ring.length > 0) ringBytes -= ring.shift()!.bytes;
        // The seeded seq never falls behind the ring, so new output cannot collide with a saved chunk.
        const seededSeq = Math.max(seed?.seq ?? 0, ring.at(-1)?.seq ?? 0);
        const session: Session = {
          id,
          ownerKey,
          originConnection: who.originConnection,
          attachedConnection: who.attachedConnection,
          clientTerminalId: options.clientTerminalId ?? null,
          cwd: opening.cwd,
          cols: Math.max(1, opening.cols),
          rows: Math.max(1, opening.rows),
          pty,
          scope,
          cursor: { seen: false, waiting: false, fallback: false },
          detachable,
          closed: false,
          exited: false,
          code: null,
          exitHandled: false,
          exitAnnounced: false,
          onExitFired: false,
          paused: false,
          createdAt: seed?.createdAt ?? Date.now(),
          lastActivityAt: seed?.lastActivityAt ?? Date.now(),
          seq: seededSeq,
          ring,
          ringBytes,
          // Only an untouched front stays partial: a trimmed or empty ring starts whole.
          partialFront: ring.length > 0 && ring[0]!.seq === (seed?.ring.at(0)?.seq ?? -1) && (seed?.partialFront ?? false),
          replay: null,
          dataWake: Deferred.makeUnsafe<void>(),
          attachWake: Deferred.makeUnsafe<void>(),
          detachTimer: null,
          tombstoneTimer: null,
          expireAt: seed?.expireAt ?? null,
          expireTimer: null,
          fiber: null,
        };
        sessions.set(id, session);
        // The slot is counted as a live session from here on, so the opening claim can be handed back.
        releaseSlot();
        const cursor = session.cursor;
        // What the client has not taken yet. The program is held back while it is a lot, as a terminal that is not read
        // holds it back too — unless nobody is attached, when the ring buffer churns instead of wedging the program.
        let waiting = "";
        let tail = "";
        const data = pty.onData((text) => {
          waiting += text;
          if (process.platform === "win32" && !cursor.seen) {
            const probe = tail + text;
            if (probe.includes(CURSOR_QUERY)) {
              cursor.seen = true;
              cursor.waiting = true;
            } else tail = probe.slice(-CURSOR_QUERY.length + 1);
          }
          if (session.attachedConnection !== null && !session.paused && waiting.length >= HOLD_BACK) {
            session.paused = true;
            pty.pause();
          }
          notifyData(session);
        });
        const exit = pty.onExit(({ exitCode }) => {
          session.exited = true;
          session.code = exitCode;
          notifyData(session);
        });
        yield* Scope.addFinalizer(
          scope,
          Effect.gen(function* () {
            data.dispose();
            exit.dispose();
            if (session.detachTimer !== null) clearTimeout(session.detachTimer);
            if (session.tombstoneTimer !== null) clearTimeout(session.tombstoneTimer);
            if (session.expireTimer !== null) clearTimeout(session.expireTimer);
            sessions.delete(id);
            // Wake anyone still awaiting a replay: the deliver loop that would finish it is going away with the scope.
            cancelReplay(session);
            if (!session.exited) {
              if (process.platform === "win32") yield* run("taskkill", ["/T", "/F", "/PID", String(pty.pid)]).pipe(Effect.ignore);
              else
                yield* Effect.sync(() => {
                  try {
                    process.kill(-pty.pid, "SIGKILL");
                  } catch {
                    /* It may already have exited. */
                  }
                });
              // Killing an already-dead ConPTY spawns node-pty's console-list helper against a stale PID.
              yield* Effect.sync(() => {
                try {
                  if (process.platform !== "win32") pty.kill();
                  else pty.resume();
                } catch {
                  /* Already reaped. */
                }
              });
            }
            if (session.closed && onExit !== undefined && !session.onExitFired) {
              session.onExitFired = true;
              yield* onExit(null);
            }
          }),
        );
        const nextReplayChunk = (ring: readonly RingChunk[], after: number, target: number): RingChunk | undefined => {
          // `ring` is sorted by strictly increasing `seq`: binary search for the first chunk with `seq > after`.
          let lo = 0;
          let hi = ring.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ring[mid]!.seq <= after) lo = mid + 1;
            else hi = mid;
          }
          const found = ring[lo];
          return found !== undefined && found.seq <= target ? found : undefined;
        };
        const deliver = Effect.gen(function* () {
          for (;;) {
            if (session.closed) return;
            const replay = session.replay;
            if (replay !== null && session.attachedConnection === replay.dest) {
              const chunk = nextReplayChunk(session.ring, replay.after, replay.target);
              if (chunk !== undefined) {
                const outcome = yield* publishRaced(
                  session,
                  { type: "terminal", id, data: chunk.data, seq: chunk.seq, replay: true },
                  replay.dest,
                );
                if (outcome === "sent") replay.after = chunk.seq;
                continue;
              }
              if (session.exited && replay.exitedBefore && !session.exitAnnounced) {
                const outcome = yield* publishRaced(session, { type: "terminalExit", id, code: session.code, detached: true }, replay.dest);
                if (outcome === "sent") session.exitAnnounced = true;
                else continue;
              }
              session.replay = null;
              yield* Deferred.succeed(replay.done, undefined).pipe(Effect.ignore);
              continue;
            }
            if (waiting !== "") {
              const text = firstChunk(waiting);
              waiting = waiting.slice(text.length);
              if (waiting.length < HOLD_BACK / 4) resumePty(session);
              session.seq += 1;
              const seq = session.seq;
              appendRing(session, seq, text);
              session.lastActivityAt = Date.now();
              const dest = session.attachedConnection;
              if (dest === null) {
                // Nobody is listening: churn the ring and let the program run, however much it writes.
                resumePty(session);
                continue;
              }
              const outcome = yield* publishRaced(session, { type: "terminal", id, data: text, seq }, dest);
              if (outcome === "abandoned" && !session.closed && session.attachedConnection === dest && session.replay === null) {
                // The attachment did not actually change under the send, so nothing will replay it: send it outright.
                yield* needs.publish({ type: "terminal", id, data: text, seq }, dest);
              }
              continue;
            }
            if (session.exited) {
              if (!session.exitHandled) {
                session.exitHandled = true;
                session.lastActivityAt = Date.now();
                if (session.detachable) session.tombstoneTimer = runLater(exitedRetentionMs, end(id));
                const dest = session.attachedConnection;
                if (dest !== null && !session.exitAnnounced) {
                  session.exitAnnounced = true;
                  const outcome = yield* publishRaced(session, { type: "terminalExit", id, code: session.code }, dest);
                  if (outcome === "abandoned") session.exitAnnounced = false;
                }
                if (onExit !== undefined && !session.onExitFired) {
                  session.onExitFired = true;
                  yield* onExit(session.code);
                }
                if (!session.detachable) {
                  sessions.delete(id);
                  return;
                }
                // A detachable terminal stays as a tombstone until its retention ends or its owner closes it.
              }
            } else if (cursor.waiting) {
              const dataWake = session.dataWake;
              const attachWake = session.attachWake;
              const answered = yield* Effect.timeoutOption(
                Effect.raceFirst(Deferred.await(dataWake), Deferred.await(attachWake)),
                CURSOR_WAIT,
              );
              if (answered._tag === "None" && cursor.waiting) {
                cursor.waiting = false;
                cursor.fallback = true;
                try {
                  pty.write(CURSOR_ANSWER);
                } catch {
                  /* The child may already have gone. */
                }
              }
              continue;
            }
            const dataWake = session.dataWake;
            const attachWake = session.attachWake;
            yield* Effect.raceFirst(Deferred.await(dataWake), Deferred.await(attachWake));
          }
        });
        // On Windows node-pty reads for one second after the program ends, then drops the rest: whatever the pipe still
        // holds is taken in as soon as the program is gone.
        const drain = Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(200);
            if (session.paused && !isAlive(pty.pid)) resumePty(session);
          }
        });
        session.fiber = yield* Effect.raceFirst(deliver, drain).pipe(
          Effect.ensuring(Effect.suspend(() => Scope.close(scope, Exit.void))),
          Effect.catchDefect((error) => Effect.logError("terminal output stopped", error)),
          Effect.forkScoped({ startImmediately: true }),
          Scope.provide(parent),
        );
        if (who.gone?.() === true) {
          yield* end(id);
          return yield* missing();
        }
        if (!session.closed && !session.exited && session.expireAt !== null && session.attachedConnection === null) {
          armExpireTimer(session);
        }
        return session;
      });

    /**
     * Claim a cap slot in the same synchronous step that checks the caps, before the first await inside the opening
     * (the login PATH, loading node-pty) can let a concurrent opening past them. The claim is handed back once the
     * session is in the map, or by `ensuring` when the opening fails or is interrupted before that.
     */
    const spawnFor = (client: Client, opening: Opening, options: SpawnOptions = {}): Effect.Effect<Session, RpcError> =>
      Effect.suspend(() => {
        if (!client.identity.scopes.includes("terminal"))
          return refuse("forbidden", "This device may not terminal.open (needs the terminal scope).");
        if (client.isGone()) return missing();
        if (needs.closing?.() === true) return refuse("conflict", "m4code is shutting down.");
        const ownerKey = ownerKeyOf(client);
        if (liveCount() + openingCount >= maxTerminals) return refuse("too_large", "Too many terminals are open.");
        if (detachedCountOf(ownerKey) >= maxDetachedPerOwner)
          return refuse("too_large", "Too many detached terminals are open for this device.");
        openingCount += 1;
        const unresumable = options.detachable === false;
        if (unresumable) openingUnresumable += 1;
        let counted = true;
        const releaseSlot = (): void => {
          if (!counted) return;
          counted = false;
          openingCount -= 1;
          if (unresumable) openingUnresumable -= 1;
        };
        return spawnOpening(
          { ownerKey, originConnection: client.connection, attachedConnection: client.connection, gone: () => client.isGone() },
          opening,
          options,
          releaseSlot,
        ).pipe(Effect.ensuring(Effect.sync(releaseSlot)));
      });

    const openCommand: Terminals["openCommand"] = (client, opening, onExit, options) =>
      Effect.map(spawnFor(client, opening, { onExit, detachable: options?.detachable }), (session) => session.id);

    /** The session only its owner may touch, if there is one: another owner's reads as though it were not there. */
    const owned = (client: Client, id: string): Session | undefined => {
      const session = sessions.get(id);
      return session !== undefined && session.ownerKey === ownerKeyOf(client) ? session : undefined;
    };

    const infoOf = (session: Session): TerminalInfo => ({
      id: session.id,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      attached: session.attachedConnection !== null,
      exited: session.exited,
      ...(session.exited ? { code: session.code } : {}),
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      seq: session.seq,
    });

    const area: Area = (client, method, params) =>
      Effect.gen(function* () {
        if (method === "terminal.open") {
          const asked = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            cols: d.required(p, "cols", d.u16),
            rows: d.required(p, "rows", d.u16),
            clientTerminalId: d.maybe(p, "clientTerminalId", d.string),
          }));
          if (asked.clientTerminalId !== null) {
            if (client.isGone()) return yield* missing();
            const ownerKey = ownerKeyOf(client);
            const key = `${ownerKey}\0${asked.clientTerminalId}`;
            // A retried opening takes the same terminal over, at the size now asked for, instead of spawning another.
            const takeOver = (existing: Session) => {
              attachQuiet(existing, client.connection);
              existing.cols = Math.max(1, asked.cols);
              existing.rows = Math.max(1, asked.rows);
              try {
                existing.pty.resize(existing.cols, existing.rows);
              } catch {
                /* It may already have gone. */
              }
              return { id: existing.id, seq: existing.seq, cols: existing.cols, rows: existing.rows };
            };
            for (;;) {
              const existing = [...sessions.values()].find(
                (s) => s.ownerKey === ownerKey && s.clientTerminalId === asked.clientTerminalId && !s.exited && !s.closed,
              );
              if (existing !== undefined) return takeOver(existing);
              const pending = openingByClient.get(key);
              if (pending === undefined) break;
              // Another opening for this id is still on its way: join it instead of spawning a second terminal.
              const opened = yield* Deferred.await(pending);
              if (sessions.get(opened.id) === opened && !opened.closed && !opened.exited) return takeOver(opened);
            }
            const openingDeferred = Deferred.makeUnsafe<Session, RpcError>();
            openingByClient.set(key, openingDeferred);
            const spawned: { session: Session | null } = { session: null };
            const opening = Effect.gen(function* () {
              const cwd = yield* folder(needs, asked.cwd);
              const custom = needs.shell()?.trim() || null;
              const shell = custom === null ? yield* defaultShell(null) : { program: custom, args: [] };
              const session = yield* spawnFor(
                client,
                { cwd, cols: asked.cols, rows: asked.rows, ...shell },
                { detachable: true, clientTerminalId: asked.clientTerminalId },
              );
              spawned.session = session;
              return { id: session.id, seq: session.seq, cols: session.cols, rows: session.rows };
            });
            return yield* opening.pipe(
              Effect.onExit((exit) =>
                Effect.suspend(() => {
                  if (openingByClient.get(key) === openingDeferred) openingByClient.delete(key);
                  if (spawned.session !== null) return Deferred.succeed(openingDeferred, spawned.session).pipe(Effect.ignore);
                  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : null;
                  const error =
                    failure !== null && failure._tag === "Some" ? failure.value : refuse("failed", "The terminal opening was interrupted.");
                  return Deferred.fail(openingDeferred, error).pipe(Effect.ignore);
                }),
              ),
            );
          }
          const cwd = yield* folder(needs, asked.cwd);
          const custom = needs.shell()?.trim() || null;
          const shell = custom === null ? yield* defaultShell(null) : { program: custom, args: [] };
          const session = yield* spawnFor(
            client,
            { cwd, cols: asked.cols, rows: asked.rows, ...shell },
            { detachable: true, clientTerminalId: asked.clientTerminalId },
          );
          return { id: session.id, seq: session.seq, cols: session.cols, rows: session.rows };
        }
        if (method === "terminal.list") {
          yield* read(params, () => ({}));
          const ownerKey = ownerKeyOf(client);
          return [...sessions.values()].filter((s) => s.ownerKey === ownerKey).map(infoOf);
        }
        if (method === "terminal.attach") {
          const asked = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            afterSeq: d.maybe(p, "afterSeq", d.u64),
          }));
          const session = owned(client, asked.id);
          if (session === undefined || session.closed) return yield* missing();
          if (client.isGone()) return yield* missing();
          const after = asked.afterSeq ?? 0;
          const truncated = truncatedFor(session, after);
          const fromSeq = truncated ? firstSeqOf(session) : after + 1;
          const done = attachWithReplay(session, client.connection, after);
          yield* Deferred.await(done);
          if (sessions.get(session.id) !== session || session.closed) return yield* missing();
          const result: TerminalAttach = {
            id: session.id,
            seq: session.seq,
            cols: session.cols,
            rows: session.rows,
            exited: session.exited,
            ...(session.exited ? { code: session.code } : {}),
            truncated,
            fromSeq,
          };
          return result;
        }
        if (!["terminal.input", "terminal.resize", "terminal.close", "terminal.detach"].includes(method))
          return yield* refuse("unsupported", `${method} is not available yet.`);
        const parsed = yield* read(params, (p) => ({
          id: d.required(p, "id", d.string),
          data: method === "terminal.input" ? d.required(p, "data", d.string) : "",
          cols: method === "terminal.resize" ? d.required(p, "cols", d.u16) : 1,
          rows: method === "terminal.resize" ? d.required(p, "rows", d.u16) : 1,
        }));
        const session = sessions.get(parsed.id);
        if (session !== undefined && session.ownerKey !== ownerKeyOf(client)) return yield* missing();
        if (method === "terminal.close") {
          if (session !== undefined) yield* end(parsed.id);
          return null;
        }
        if (session === undefined || session.closed) return yield* missing();
        if (method === "terminal.detach") {
          if (session.attachedConnection === client.connection) {
            detachNow(session);
            const evictions = trimDetachedFor(session.ownerKey);
            if (evictions.length > 0) yield* Effect.forEach(evictions, (evict) => evict, { discard: true });
          }
          return null;
        }
        if (session.exited) return yield* missing();
        let input = parsed.data;
        if (method === "terminal.input") {
          const report = cursorReportLength(input);
          if (session.cursor.waiting && report > 0) {
            session.cursor.waiting = false;
          } else if (session.cursor.fallback && report > 0) {
            session.cursor.fallback = false;
            input = input.slice(report);
            if (input === "") return null;
          }
        }
        if (method === "terminal.resize") {
          session.cols = Math.max(1, parsed.cols);
          session.rows = Math.max(1, parsed.rows);
        }
        session.lastActivityAt = Date.now();
        if (session.attachedConnection === null) armDetachTimer(session);
        yield* Effect.try({
          try: () =>
            method === "terminal.input"
              ? session.pty.write(input)
              : session.pty.resize(Math.max(1, parsed.cols), Math.max(1, parsed.rows)),
          catch: (error) =>
            refuse(
              "failed",
              `${method === "terminal.input" ? "The terminal did not take the input" : "The terminal could not be resized"}: ${messageOf(error)}`,
            ),
        });
        return null;
      });
    /** The scrollback a saved terminal keeps: whole chunks dropped from the front until both caps hold. */
    const savedRing = (session: Session): { ring: { seq: number; data: string }[]; partialFront: boolean } => {
      // Slice to the tail first: a byte-by-byte stream can hold far more chunks than the cap keeps.
      const offset = Math.max(0, session.ring.length - MAX_SAVED_RING_CHUNKS);
      const chunks = session.ring.slice(offset).map((chunk) => ({ seq: chunk.seq, data: chunk.data }));
      const sizes = chunks.map((chunk) => JSON.stringify(chunk).length + 1);
      let total = sizes.reduce((sum, size) => sum + size, 2);
      let first = 0;
      while (first < chunks.length - 1 && total > MAX_SAVED_RING_CHARS) {
        total -= sizes[first]!;
        first += 1;
      }
      // A front that lost its first chunk is whole again; only an untouched partial front stays partial.
      return { ring: chunks.slice(first), partialFront: offset === 0 && first === 0 && session.partialFront };
    };

    /**
     * Freezes every live detachable terminal and writes it to the saved store, in one synchronous step: a deliver
     * fiber resumes only at its loop top, where a closed session returns, so no output or seq moves between the
     * freeze and the read and the saved seq matches what clients saw.
     */
    const snapshot = (): void => {
      const store = needs.saved;
      if (store === undefined) return;
      const now = Date.now();
      const saved = [...sessions.values()].filter((session) => !session.exited && !session.closed && session.detachable);
      for (const session of saved) session.closed = true;
      store.write(
        saved.map((session) => {
          const { ring, partialFront } = savedRing(session);
          return {
            id: session.id,
            ownerKey: session.ownerKey,
            clientTerminalId: session.clientTerminalId,
            cwd: session.cwd,
            cols: session.cols,
            rows: session.rows,
            seq: session.seq,
            ring,
            partialFront,
            createdAt: session.createdAt,
            lastActivityAt: session.lastActivityAt,
            // Keep an unclaimed restore's hard deadline and a detached terminal's idle age across another restart.
            savedAt:
              session.expireAt !== null
                ? session.expireAt - detachedTtlMs
                : session.attachedConnection === null
                  ? Math.min(now, session.lastActivityAt)
                  : now,
          };
        }),
      );
    };

    /** Respawns what a previous stop saved, as detached sessions with their scrollback; each failure is skipped. */
    const restoreSaved: Effect.Effect<void> = Effect.suspend(() => {
      const store = needs.saved;
      if (store === undefined) return Effect.void;
      const rows = store.read();
      const now = Date.now();
      return Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            // A row the detached TTL has already outlived is dropped, not respawned.
            if (now - row.savedAt >= detachedTtlMs) return;
            // Never respawn over a live terminal: not the same id, nor the same owner and client terminal id.
            if (sessions.has(row.id)) return;
            if (
              row.clientTerminalId !== null &&
              [...sessions.values()].some(
                (s) => s.ownerKey === row.ownerKey && s.clientTerminalId === row.clientTerminalId && !s.exited && !s.closed,
              )
            ) {
              return;
            }
            if (liveCount() + openingCount >= maxTerminals) return;
            // Restored terminals carry their own hard deadline, so they do not count against the detached cap.
            const detached = [...sessions.values()].filter(
              (s) => s.ownerKey === row.ownerKey && !s.exited && s.attachedConnection === null && s.expireAt === null,
            ).length;
            if (detached >= maxDetachedPerOwner) return;
            const cwd = yield* folder(needs, row.cwd).pipe(Effect.catch(() => Effect.succeed(null)));
            if (cwd === null) return;
            const custom = needs.shell()?.trim() || null;
            const shell = custom === null ? yield* defaultShell(null) : { program: custom, args: [] };
            // A clock that jumped backward must not push the deadline past now + ttl.
            const savedAt = Math.min(row.savedAt, now);
            yield* spawnOpening(
              { ownerKey: row.ownerKey, originConnection: "", attachedConnection: null },
              { cwd, program: shell.program, args: shell.args, cols: row.cols, rows: row.rows },
              {
                detachable: true,
                clientTerminalId: row.clientTerminalId,
                seed: {
                  id: row.id,
                  // The reset chunk sits between the old scrollback and whatever the fresh shell draws.
                  ring: [...row.ring, { seq: row.seq + 1, data: RESTORED_RESET }],
                  seq: row.seq + 1,
                  partialFront: row.partialFront,
                  createdAt: row.createdAt,
                  lastActivityAt: row.lastActivityAt,
                  expireAt: savedAt + detachedTtlMs,
                },
              },
              () => undefined,
            );
          }).pipe(Effect.catch((error) => Effect.logWarning(`a saved terminal could not be restored: ${messageOf(error)}`))),
        { discard: true },
      );
    });

    return {
      area,
      openCommand,
      hasSessions: () => [...sessions.values()].some((s) => !s.exited),
      hasUnresumable: () => openingUnresumable > 0 || [...sessions.values()].some((s) => !s.exited && !s.detachable),
      snapshot,
      restoreSaved,
      commitSaved: () => {
        needs.saved?.clear();
      },
      discardSaved: () => {
        needs.saved?.clear();
      },
      closeAll,
      closeOf: (connection) =>
        Effect.suspend(() =>
          Effect.forEach(
            [...sessions]
              .filter(([, s]) => s.attachedConnection === connection || s.originConnection === connection)
              .map(([id]) => id),
            end,
            { discard: true },
          ),
        ),
      detachOf: (connection) =>
        Effect.suspend(() => {
          const endings: Effect.Effect<void>[] = [];
          const affectedOwners = new Set<string>();
          for (const session of sessions.values()) {
            if (session.detachable) {
              if (session.attachedConnection === connection) {
                detachNow(session);
                affectedOwners.add(session.ownerKey);
              }
            } else if (session.attachedConnection === connection || session.originConnection === connection) {
              endings.push(end(session.id));
            }
          }
          for (const ownerKey of affectedOwners) endings.push(...trimDetachedFor(ownerKey));
          return endings.length === 0 ? Effect.void : Effect.forEach(endings, (ending) => ending, { discard: true });
        }),
    };
  });
