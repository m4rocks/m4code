/**
 * Keeping the agents' CLIs: whether one is installed and signed in, what installs or updates it, and signing out. Every
 * command here is the CLI's own or its maker's installer.
 */
import { realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { Clock, type Duration, Effect, Option } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { HarnessSetup } from "@/protocol/HarnessSetup";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { run } from "../platform/command.ts";
import { findExecutable, loginPathEnv, reloadPath } from "../platform/find.ts";
import { homeDir, pathKey } from "../platform/paths.ts";
import { powershell } from "../platform/powershell.ts";
import { type Adapter, AUTH_UNKNOWN, type AuthReading, type AuthStatus } from "./adapter.ts";
import { probeLock } from "./probe.ts";

/** How long a CLI gets to answer. */
const PATIENCE = "10 seconds";
/** A version check gets longer: some CLIs take 25 seconds to start cold on Windows, and nobody waits on a page for it. */
const VERSION_PATIENCE = "1 minute";
/** How long a sign-in status is taken as still true. */
const AUTH_FOR = 60_000;
const UPDATE_TIMEOUT = 15_000;
const WINDOWS = process.platform === "win32";

export interface MaintenanceNeeds {
  /** A test or demo host's agent stands in for every CLI, whose logins must not be asked about. */
  readonly fakeAgent: boolean;
  /** Where `npm` and `uv` are. */
  readonly find?: (program: string) => Effect.Effect<string | null>;
  readonly reloadPath?: Effect.Effect<void>;
  readonly fetch?: typeof fetch;
  /** A fresh sign-in read differs from the one before it for this agent. */
  readonly onAuthChanged?: (harness: Harness) => Effect.Effect<void>;
}

export interface UpdateCheck {
  readonly current: string | null;
  readonly latest: string | null;
  readonly selfUpdates: boolean;
  /** The command that updates it, or null when m4code cannot do so safely. */
  readonly command: string | null;
}

/** What installing or updating runs, in a terminal. */
export interface InstallPlan {
  readonly program: string;
  readonly args: readonly string[];
  /** The command as the user would type it. */
  readonly command: string;
  /** Whether this run installs a CLI that was not here before, as opposed to updating one that was. */
  readonly fresh: boolean;
}

export const homeFolder = (): string => homeDir() ?? process.cwd();

/** Antigravity's installer cannot upgrade an existing CLI: its scripts stop at a notice, because agy updates itself
 * during regular runs. m4code therefore never offers it as an update. */
export const selfUpdates = (adapter: Adapter): boolean => adapter.installer === "antigravity";

export function installCommand(adapter: Adapter): string {
  const { installer } = adapter;
  if (installer === "claude") {
    return WINDOWS ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash";
  }
  if (installer === "antigravity") {
    return WINDOWS
      ? "irm https://antigravity.google/cli/install.ps1 | iex"
      : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
  }
  return "npm" in installer ? `npm install -g ${installer.npm}` : `uv tool install --upgrade --force ${installer.uv}`;
}

/** Runs a CLI for its answer: null when it cannot start or does not end in time, and it ends with what it started. */
const runQuiet = (program: string, args: readonly string[], patience: Duration.Input = PATIENCE) =>
  Effect.gen(function* () {
    const env = {
      ...(yield* loginPathEnv),
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      DISABLE_AUTOUPDATER: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
    };
    const done = yield* run(program, args, { env }).pipe(
      Effect.timeoutOption(patience),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.match(done, {
      onNone: () => null,
      onSome: (out) => ({ ok: out.code === 0, stdout: out.stdout.toString("utf8").trim(), stderr: out.stderr.trim() }),
    });
  });

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

export function createMaintenance(needs: MaintenanceNeeds) {
  const find = needs.find ?? findExecutable;
  const reload = needs.reloadPath ?? reloadPath;
  const busy = new Set<Harness>();
  const readings = new Map<Harness, { readonly executable: string | null; readonly at: number; readonly reading: AuthReading }>();
  /** The last status actually read from each CLI, kept across cache invalidations so a change is noticed, and answered
   * when the probe lock is busy. */
  const lastReads = new Map<Harness, { readonly executable: string | null; readonly reading: AuthReading }>();
  /** Raised by every invalidation, so a probe that was already running does not put back what was thrown away. */
  let generation = 0;
  const generations = new Map<Harness, number>();
  /** Changes when this agent's cache is thrown away, alone or with every other's. */
  const generationOf = (harness: Harness) => generation + (generations.get(harness) ?? 0);

  const invalidate = (harness: Harness | null): void => {
    if (harness === null) generation++;
    else generations.set(harness, (generations.get(harness) ?? 0) + 1);
    if (harness === null) readings.clear();
    else readings.delete(harness);
  };

  const sameReading = (a: AuthReading, b: AuthReading): boolean =>
    a.authenticated === b.authenticated && a.account === b.account;

  /** One setup action per harness at a time. Answers what ends it; calling that twice does nothing. */
  const claim = (adapter: Adapter): Effect.Effect<() => void, RpcError> =>
    Effect.suspend(() => {
      const { harness, name } = adapter;
      if (busy.has(harness)) {
        return Effect.fail(
          refuse("conflict", `Another setup action for ${name} is running. Wait for it to finish and try again.`),
        );
      }
      busy.add(harness);
      let held = true;
      return Effect.succeed(() => {
        if (held) busy.delete(harness);
        held = false;
      });
    });

  /** Reads the sign-in status: the status command run on the executable `locate` found, or the adapter's own asking, for
   * one with no such command. A read that cannot be had says unknown, never signed out. */
  const readStatus = (status: AuthStatus, executable: string | null): Effect.Effect<AuthReading> =>
    "ask" in status
      ? status.ask().pipe(
          Effect.timeoutOption(PATIENCE),
          Effect.map(Option.getOrElse(() => AUTH_UNKNOWN)),
          Effect.orElseSucceed(() => AUTH_UNKNOWN),
        )
      : Effect.gen(function* () {
          if (executable === null) return AUTH_UNKNOWN;
          const out = yield* runQuiet(executable, status.args);
          return out === null ? AUTH_UNKNOWN : status.read(out.ok, out.stdout, out.stderr);
        });

  const signInStatus = (adapter: Adapter, executable: string | null): Effect.Effect<AuthReading> =>
    Effect.gen(function* () {
      const { harness, signIn } = adapter;
      const { status } = signIn;
      if (status === null) return AUTH_UNKNOWN;
      const known = Effect.map(Clock.currentTimeMillis, (now) => {
        const last = readings.get(harness);
        return last !== undefined && last.executable === executable && now - last.at < AUTH_FOR ? last.reading : null;
      });
      const cached = yield* known;
      if (cached !== null) return cached;
      // Alone with the other lookups of this agent: two processes refreshing one login would lose it. A model check
      // that holds the lock must not hold up the agent's page: a busy lock answers the last reading actually made on
      // the same executable, so it neither clears nor invents a sign-in state.
      return yield* probeLock(harness)
        .withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            const meanwhile = yield* known;
            if (meanwhile !== null) return meanwhile;
            // A read overtaken by an invalidation may show the old sign-in, and whoever invalidated could not get
            // the lock to read again, so it is read once more here. One overtaken again is not recorded.
            let started = generationOf(harness);
            let reading = yield* readStatus(status, executable);
            if (started !== generationOf(harness)) {
              started = generationOf(harness);
              reading = yield* readStatus(status, executable);
            }
            if (started === generationOf(harness)) {
              const previous = lastReads.get(harness)?.reading;
              lastReads.set(harness, { executable, reading });
              readings.set(harness, { executable, at: yield* Clock.currentTimeMillis, reading });
              if (previous !== undefined && !sameReading(previous, reading) && needs.onAuthChanged !== undefined) {
                yield* needs.onAuthChanged(harness);
              }
            }
            return reading;
          }),
        )
        .pipe(
          Effect.map(
            Option.getOrElse(() => {
              const last = lastReads.get(harness);
              return last !== undefined && last.executable === executable ? last.reading : AUTH_UNKNOWN;
            }),
          ),
        );
    });

  /** The sign-in reading of an adapter, cached like `setup` reads it: its status command run on the executable `locate`
   * finds, or its own asking. Fake-agent hosts never run a real CLI, so they read unknown. */
  const authReading = (adapter: Adapter, configured: string | null): Effect.Effect<AuthReading> =>
    Effect.gen(function* () {
      if (needs.fakeAgent) return AUTH_UNKNOWN;
      const { status } = adapter.signIn;
      if (status === null) return AUTH_UNKNOWN;
      if ("ask" in status) return yield* signInStatus(adapter, null);
      const executable = yield* adapter.signIn.locate(configured);
      if (executable !== null) return yield* signInStatus(adapter, executable);
      // With no CLI to ask, nothing read from an earlier one still holds.
      lastReads.delete(adapter.harness);
      return AUTH_UNKNOWN;
    });

  /** The last sign-in actually read, without reading again. */
  const lastReading = (harness: Harness): AuthReading => lastReads.get(harness)?.reading ?? AUTH_UNKNOWN;

  const setup = (adapter: Adapter, configured: string | null): Effect.Effect<HarnessSetup> =>
    Effect.gen(function* () {
      const signInExecutable = yield* adapter.signIn.locate(configured);
      const found = signInExecutable ?? (yield* adapter.discover(configured));
      const reading = yield* authReading(adapter, configured);
      return {
        installed: found !== null,
        executable: found,
        authenticated: reading.authenticated,
        account: reading.account,
        installCommand: installCommand(adapter),
        canSignOut: adapter.signIn.logoutArgs.length > 0,
      };
    });

  const findNpm = find(WINDOWS ? "npm.cmd" : "npm");
  /** `find`, looking at the `PATH` again for a tool installed since m4code started. */
  const findReloading = <A>(look: Effect.Effect<A | null>): Effect.Effect<A | null> =>
    Effect.flatMap(look, (found) => (found === null ? Effect.andThen(reload, look) : Effect.succeed(found)));

  /** Whether the installer targets the CLI that was found, rather than adding a second copy elsewhere on the PATH. */
  const installerMatches = (adapter: Adapter, executable: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const { installer } = adapter;
      const dir = dirname(executable);
      if (installer === "antigravity" && WINDOWS) {
        const local = process.env["LOCALAPPDATA"];
        return local !== undefined && samePath(dir, join(local, "agy", "bin"));
      }
      if (installer === "claude" || installer === "antigravity") return samePath(dir, join(homeFolder(), ".local", "bin"));
      if ("uv" in installer) {
        const uv = yield* findReloading(find("uv"));
        if (uv === null) return false;
        const bin = yield* runQuiet(uv, ["tool", "dir", "--bin"]);
        const root = yield* runQuiet(uv, ["tool", "dir"]);
        return (
          bin?.ok === true &&
          root?.ok === true &&
          samePath(dir, bin.stdout) &&
          isFile(join(root.stdout, installer.uv, "uv-receipt.toml"))
        );
      }
      const npm = yield* findReloading(findNpm);
      if (npm === null) return false;
      const root = yield* runQuiet(npm, ["root", "-g"]);
      if (root?.ok !== true) return false;
      const packaged = join(root.stdout, installer.npm);
      // On Windows the global commands sit beside `node_modules`; elsewhere they link into the package.
      if (WINDOWS) return samePath(dirname(root.stdout), dir) && isFile(join(packaged, "package.json"));
      try {
        // Both sides resolved: the prefix npm reports may itself be reached through a link.
        return realpathSync(executable).startsWith(realpathSync(packaged) + sep);
      } catch {
        return false;
      }
    });

  const latestVersion = (url: string, path: readonly string[]): Effect.Effect<string | null> =>
    Effect.tryPromise(async (signal) => {
      const response = await (needs.fetch ?? fetch)(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(UPDATE_TIMEOUT)]),
      });
      return response.ok ? text(at((await response.json()) as unknown, ...path)) : null;
    }).pipe(Effect.orElseSucceed(() => null));

  const release = (adapter: Adapter): readonly [url: string, version: readonly string[]] => {
    const { installer } = adapter;
    if (installer === "claude") return ["https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest", ["version"]];
    if (installer === "antigravity") {
      const os = WINDOWS ? "windows" : "darwin";
      const arch = process.arch === "arm64" ? "arm64" : "amd64";
      return [`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}.json`, ["version"]];
    }
    return "npm" in installer
      ? [`https://registry.npmjs.org/${installer.npm.replace("/", "%2f")}/latest`, ["version"]]
      : [`https://pypi.org/pypi/${installer.uv}/json`, ["info", "version"]];
  };

  /** Installed and newest versions, or null when the CLI is not there. */
  const checkUpdate = (adapter: Adapter, configured: string | null): Effect.Effect<UpdateCheck | null, RpcError> =>
    Effect.gen(function* () {
      const executable = yield* adapter.signIn.locate(configured);
      if (executable === null) return null;
      const out = yield* runQuiet(executable, ["--version"], VERSION_PATIENCE);
      if (out?.ok !== true) return yield* refuse("failed", "Could not read the installed version.");
      const current = out.stdout
        .split(/\s+/)
        .map((word) => word.replace(/^v+/, ""))
        .find((word) => /^[0-9]/.test(word));
      const latest = yield* latestVersion(...release(adapter));
      const offered = configured === null && !selfUpdates(adapter) && (yield* installerMatches(adapter, executable));
      return {
        current: current ?? null,
        latest,
        selfUpdates: selfUpdates(adapter),
        command: offered ? installCommand(adapter) : null,
      };
    });

  /** The command that installs or updates the CLI, or why the installer must not run for the CLI as found. */
  const installPlan = (adapter: Adapter, configured: string | null): Effect.Effect<InstallPlan, RpcError> =>
    Effect.gen(function* () {
      const { installer, name } = adapter;
      const existing = yield* adapter.signIn.locate(configured);
      // A configured path or a CLI outside the installer's reach needs the original installer.
      if (configured !== null || (existing !== null && !(yield* installerMatches(adapter, existing)))) {
        return yield* refuse("conflict", `Use the original installer to update ${name} or check its configured path.`);
      }
      if (existing !== null && selfUpdates(adapter)) {
        return yield* refuse(
          "unsupported",
          `${name} updates itself in the background during regular runs. Delete the existing binary and install again for a fresh installation.`,
        );
      }
      const command = installCommand(adapter);
      const plan = (program: string, args: readonly string[]) => ({ program, args, command, fresh: existing === null });
      if (installer === "claude" || installer === "antigravity") {
        return WINDOWS
          ? plan((yield* find("powershell.exe")) ?? powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command])
          : plan("/bin/bash", ["-o", "pipefail", "-c", command]);
      }
      if ("uv" in installer) {
        const uv = yield* findReloading(find("uv"));
        if (uv === null) {
          return yield* refuse("unsupported", `Install uv from https://docs.astral.sh/uv/ first to install ${name}.`);
        }
        return plan(uv, ["tool", "install", "--upgrade", "--force", installer.uv]);
      }
      const npm = yield* findReloading(findNpm);
      if (npm === null) return yield* refuse("unsupported", `Install Node.js and npm first to install ${name}.`);
      return plan(npm, ["install", "-g", installer.npm]);
    });

  /** The sign-in CLI, after signing out of it when asked. */
  const prepareAuth = (adapter: Adapter, configured: string | null, signOut: boolean): Effect.Effect<string, RpcError> =>
    Effect.gen(function* () {
      const { harness, name, signIn } = adapter;
      const executable = yield* findReloading(signIn.locate(configured));
      if (executable === null) return yield* refuse("unsupported", `Install ${name} first.`);
      if (!signOut) return executable;
      const out = yield* runQuiet(executable, signIn.logoutArgs).pipe(Effect.ensuring(Effect.sync(() => invalidate(harness))));
      if (out === null) return yield* refuse("failed", `Could not run ${name} logout. Recheck your account.`);
      if (!out.ok) return yield* refuse("failed", `Could not sign out of ${name}. ${out.stderr || out.stdout}`);
      return executable;
    });

  return { claim, invalidate, authReading, lastReading, setup, checkUpdate, installPlan, prepareAuth, reloadPath: reload };
}
