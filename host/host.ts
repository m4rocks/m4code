import type { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { MachineKind } from "@/protocol/MachineKind";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { WorktreeBase } from "@/protocol/WorktreeBase";

import type { Failure, RpcError } from "./base/errors.ts";
import type { Attachments } from "./core/attachments.ts";
import type { EventBus } from "./core/events.ts";
import type { Folders } from "./core/folders.ts";
import type { Harnesses } from "./core/harnesses.ts";
import type { PlaceLocks, QueueHoldCounts, WatchedSends } from "./core/holds.ts";
import type { LiveSessions } from "./core/live.ts";
import type { Notifier } from "./core/notify.ts";
import type { PeerBook } from "./core/peer-book.ts";
import type { Presence } from "./core/presence.ts";
import type { Sessions } from "./core/sessions.ts";
import type { SettingsService } from "./core/settings.ts";
import type { Titles } from "./core/titles.ts";
import type { UpdateController } from "./core/updates.ts";
import type { Adapter } from "./harness/adapter.ts";
import type { Auth } from "./server/auth.ts";
import type { Db } from "./store/db.ts";
import type { TextGenerationModel } from "./store/settings.ts";

/**
 * The host, as its parts see each other: owns sessions, the store, files, git, terminals and language servers, and serves
 * them to clients over one WebSocket. It never learns whether a window exists; the desktop is just another client.
 *
 * Every part is a small class or a set of functions with one job. `compose.ts` puts them together.
 */
export interface Host {
  readonly data: string;
  readonly environmentId: string;
  readonly hostName: string;
  readonly machine: MachineKind | null;
  /** Run something in the background, on the host's own runtime, until the host ends. */
  readonly fork: (effect: Effect.Effect<unknown>) => void;

  readonly db: Db;
  readonly events: EventBus;
  readonly settings: SettingsService;
  readonly live: LiveSessions;
  readonly sessions: Sessions;
  readonly presence: Presence;
  readonly folders: Folders;
  readonly attachments: Attachments;
  readonly titles: Titles;
  readonly harnesses: Harnesses;
  readonly notifier: Notifier;
  readonly holds: QueueHoldCounts;
  readonly sends: WatchedSends;
  readonly places: PlaceLocks;
  readonly peerBook: PeerBook;
  readonly auth: Auth;
  readonly updates: UpdateController;

  readonly adapter: (harness: Harness) => Adapter;
  /** Ask a model for a short text, with no tools. */
  readonly complete: (model: TextGenerationModel, system: string, prompt: string, patienceMs: number) => Effect.Effect<string, Failure>;

  readonly network: Network;
  readonly insight: Insight;
  readonly worktrees: Worktrees;
  readonly subagents: Subagents;
  readonly peers: Peers;
  /** Bring every agent's skill folders up to date, in the background. */
  readonly syncSkills: (extra: Harness | null) => void;
  readonly usageWindows: () => readonly UsageWindow[];
}

/** Where this host can be reached. */
export interface Network {
  /** The address for another machine or a hosted web client: Tailscale's HTTPS, else the tailnet, else loopback. */
  readonly address: () => string | null;
  readonly port: () => number | null;
}

export interface Insight {
  /** The effort nearest to `effort` that this model takes. */
  readonly fitEffort: (harness: Harness, model: string | null, effort: string | null) => string | null;
  /** Note why the next turn rereads the whole conversation. */
  readonly bust: (threadId: string, reason: string) => void;
  /** Whether m4code offers advice on its own. */
  readonly suggests: () => boolean;
}

export interface Worktrees {
  /** The worktree called `name` of the repository at `folder`, made when there is none. */
  readonly startIn: (folder: string, name: string, base: WorktreeBase) => Effect.Effect<string, RpcError>;
  /** A new worktree with a name of its own. */
  readonly create: (folder: string, threadId: string) => Effect.Effect<string, RpcError>;
  readonly removeIfMerged: (threadId: string) => Effect.Effect<void>;
}

export interface Subagents {
  /** Keep these sessions from reporting to whoever started them: that one stops them and does not wait for it. */
  readonly silence: (threadIds: readonly string[]) => void;
}

export interface Peers {
  /** Tell linked desktops soon that something they share changed. */
  readonly schedulePush: () => void;
}
