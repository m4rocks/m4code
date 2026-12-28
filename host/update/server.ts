/**
 * The headless Linux server's own updater. A packaged `m4code-server` runs as a systemd user service with no desktop
 * shell, so the host checks the release feed itself, stages a verified unpack beside the package, and swaps it in as
 * its last act before exiting non-zero — the unit's `Restart=on-failure` then starts the new version. A detached helper
 * could not do this: the unit's default `KillMode=control-group` kills it with the service.
 */
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, sep } from "node:path";

import { Effect } from "effect";

import type { UpdateCommand } from "@/protocol/UpdateState";

import { type Failure, messageOf } from "../base/errors.ts";
import { VERSION } from "../base/version.ts";
import type { AppFields, HostAppUpdater } from "../core/updates.ts";
import { log } from "../logging.ts";
import { run, type RunOptions } from "../platform/command.ts";
import { ENDPOINT, PUBLIC_KEY } from "./config.ts";
import { downloadRelease, findRelease, type UpdateSource } from "./download.ts";
import { serverTarget, type Release } from "./manifest.ts";

/** How long one unpack or staged-build run may take before the check fails. */
const RUN_WITHIN_MS = 120_000;

/**
 * The package folder when this process is a packaged server under systemd, else null. The launcher `exec`s Node on
 * `<root>/out/host.mjs`, so the bundle's path names the folder and keeps the pid systemd put in `SYSTEMD_EXEC_PID`.
 * An env var would leak to the agents the host starts, so the gate is the layout and the pid instead. The unit must
 * keep `Restart=on-failure` (the `service` subcommand writes one): the swap exits non-zero to restart into the new
 * version.
 */
export function serverRoot(
  argv1: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  pid: number = process.pid,
): string | null {
  if (platform !== "linux" || argv1 === undefined) return null;
  const marker = `${sep}out${sep}host.mjs`;
  if (!argv1.endsWith(marker)) return null;
  const root = argv1.slice(0, -marker.length);
  if (root === "" || !existsSync(join(root, "bin", "m4code-server"))) return null;
  if (env["SYSTEMD_EXEC_PID"] !== String(pid)) return null;
  return root;
}

export interface ServerUpdaterNeeds {
  readonly root: string;
  /** Refuses while sessions or terminals are busy, and honours auto-resume. */
  readonly prepareUpdate: Effect.Effect<void, Failure>;
  /** Ends the host, delayed so the command's answer gets out first. */
  readonly endRequested: () => void;
  /** Reports state to the controller, settling the command that names `replyTo`. */
  readonly report: (fields: Partial<AppFields>, replyTo?: string | null, replyError?: string | null) => void;
  /** The feed to check; the default reads the production feed, or the test overrides a spike build sets. */
  readonly source?: () => UpdateSource;
  readonly now?: () => number;
}

export function serverUpdater(needs: ServerUpdaterNeeds): HostAppUpdater {
  const { root } = needs;
  const next = `${root}.next`;
  const previous = `${root}.previous`;
  const now = needs.now ?? Date.now;
  // Written into the bundle at pack time like the desktop's (vite.config.ts buildConstants), so a running server
  // cannot be pointed at another feed by its environment; a test pack bakes in its own feed and key, and `||` because
  // an unset var is written as an empty string.
  const source = needs.source ?? (() => {
    const endpoint = process.env.M4CODE_UPDATE_ENDPOINT || ENDPOINT;
    return {
      endpoint,
      publicKey: process.env.M4CODE_UPDATE_KEY || PUBLIC_KEY,
      current: VERSION,
      targets: [serverTarget()],
      fetch,
      // A baked-in test feed may be served from this machine, as the desktop's spike feed is.
      loopback: endpoint !== ENDPOINT,
    };
  });
  let waiters: string[] = [];
  let checking: Promise<void> | null = null;
  /** The version staged in `next` and selfchecked, or null when nothing trustworthy is staged. */
  let staged: string | null = null;
  /** Set the moment an install is accepted, before any await, so no check can touch `next` from then on. */
  let installing = false;
  let swapPending = false;

  /** A folder at a package sibling path is ours only when it holds a package; anything else is never deleted. */
  const looksLikePackage = (dir: string): boolean => existsSync(join(dir, "bin", "m4code-server"));

  /** Clears the staging folder; false when it is occupied by something that is not ours or could not be removed. */
  const clearStaging = (): boolean => {
    if (existsSync(next) && !looksLikePackage(next)) return false;
    try {
      rmSync(next, { recursive: true, force: true });
    } catch (error) {
      log("WARN", "could not remove the update's staging folder", { why: messageOf(error) });
    }
    return !existsSync(next);
  };

  // A staging folder from a host that died between check and install is stale; the previous package is kept as one
  // backup until the next swap replaces it, so a new version that will not boot can be restored with one `mv`.
  if (!clearStaging()) log("WARN", "the staging path is occupied by another folder; updates will refuse until it is moved", { next });
  staged = null;

  const settle = (fields: Partial<AppFields>, requestIds: string[]): void => {
    for (const requestId of requestIds) needs.report(fields, requestId);
  };

  /** Runs a program with a timeout; an exit code is an answer, a timeout or spawn failure throws. */
  const runWithin = async (program: string, args: readonly string[], options: RunOptions = {}) => {
    const output = await Effect.runPromise(Effect.timeout(run(program, args, options), RUN_WITHIN_MS));
    if (output.code !== 0) {
      // The selfcheck writes its diagnostic JSON to stdout, so a failure keeps whichever stream explains it.
      const why = (output.stderr || output.stdout.toString("utf8")).trim();
      throw new Error(`${program} exited ${output.code}${why === "" ? "" : `: ${why}`}`);
    }
    return output;
  };

  /** One check. Never throws: the answer is the state fields, and `staged` says what `next` now holds. */
  const computeCheck = async (): Promise<Partial<AppFields>> => {
    let release: Release | null = null;
    let touched = false;
    try {
      release = await findRelease(source());
      if (release === null) {
        // A clean feed with nothing newer withdraws any staged update, as the desktop's does.
        clearStaging();
        staged = null;
        return { status: "idle", availableVersion: null, error: null, checkedAt: now() };
      }
      if (staged === release.version && existsSync(join(next, "bin", "m4code-server"))) {
        return { status: "ready", availableVersion: staged, error: null, checkedAt: now() };
      }
      const downloaded = await downloadRelease(source(), release);
      // Unpack beside the package, on the same volume, so the swap is two renames. The release tarball wraps the
      // package in one top-level folder, stripped so `next` itself is the package, and into a folder verified empty,
      // so no stale file survives into the installed package. Only the signature is verified before anything runs;
      // the staged build then proves itself with --version and --selfcheck below.
      touched = true;
      if (!clearStaging()) throw new Error("The update's staging folder is occupied and could not be cleared.");
      mkdirSync(next, { recursive: true });
      await runWithin("tar", ["-xzf", "-", "-C", next, "--strip-components=1"], { input: downloaded.bytes });
      const command = join(next, "bin", "m4code-server");
      const said = await runWithin(command, ["--version"]);
      if (said.stdout.toString("utf8").trim() !== `m4code ${release.version}`) {
        throw new Error(`The update calls itself "${said.stdout.toString("utf8").trim()}", not m4code ${release.version}.`);
      }
      await runWithin(command, ["--selfcheck"]).catch((error: unknown) => {
        throw new Error(`The update failed its selfcheck: ${messageOf(error)}`);
      });
      staged = release.version;
      return { status: "ready", availableVersion: release.version, error: null, checkedAt: now() };
    } catch (error) {
      if (!touched && staged !== null && existsSync(join(next, "bin", "m4code-server"))) {
        // The feed or download failed before the staging folder was touched: keep the earlier update ready.
        log("WARN", "the update check failed; keeping the staged update", { why: messageOf(error) });
        return { status: "ready", availableVersion: staged, error: null, checkedAt: now() };
      }
      clearStaging();
      staged = null;
      return { status: "error", availableVersion: null, error: messageOf(error), checkedAt: now() };
    }
  };

  /** One run answers everyone who asked before it settled, including checks that joined mid-run; the end re-kicks for
   * anyone who arrived in the gap, so no request is ever dropped. */
  const runCheck = async (): Promise<void> => {
    needs.report({ status: "checking", error: null }, null);
    const fields = await computeCheck().catch((error: unknown) => ({
      status: "error" as const,
      availableVersion: null,
      error: messageOf(error),
      checkedAt: now(),
    }));
    const asked = waiters;
    waiters = [];
    settle(fields, asked);
  };

  const updater: HostAppUpdater = {
    command(action: UpdateCommand, requestId: string): void {
      if (action === "check") {
        // Once an install is accepted the staging folder is committed to the swap; a check must not touch it.
        if (installing) {
          needs.report({}, requestId);
          return;
        }
        waiters.push(requestId);
        kick();
        return;
      }
      if (action === "cancel") {
        // v1 defers nothing on this path, so there is nothing to cancel.
        needs.report({}, requestId);
        return;
      }
      if (installing) {
        needs.report({}, requestId, "An install is already in progress.");
        return;
      }
      if (checking !== null) {
        // A recheck in flight may still replace the staging folder; refuse rather than race it, and let the caller
        // retry once it settles (a recheck reuses what is already staged).
        needs.report({}, requestId, "A check is still running. Try the install again when it finishes.");
        return;
      }
      if (staged === null) {
        needs.report({}, requestId, "No downloaded update is ready. Check for updates first.");
        return;
      }
      installing = true;
      void Effect.runPromise(
        Effect.match(needs.prepareUpdate, {
          onFailure: (error) => {
            installing = false;
            needs.report({}, requestId, error.message);
          },
          onSuccess: () => {
            // Answer first — the peer's reply must be out before the host goes away — then end into the swap.
            needs.report({ status: "installing", waitingSessions: 0, error: null }, requestId);
            swapPending = true;
            needs.endRequested();
          },
        }),
      );
    },

    swapOnExit(): boolean {
      if (!swapPending) return false;
      swapPending = false;
      if (existsSync(previous) && !looksLikePackage(previous)) {
        // Never delete a folder that is not ours; leave the running package in place and restart it.
        log("ERROR", "the backup path is occupied by another folder; leaving the running package in place", { previous });
        return true;
      }
      let moved = false;
      try {
        rmSync(previous, { recursive: true, force: true });
        renameSync(root, previous);
        moved = true;
        renameSync(next, root);
      } catch (error) {
        if (moved) {
          // Put the old package back; the restart brings the old version up.
          try {
            renameSync(previous, root);
          } catch (rollback) {
            log("ERROR", "the update swap failed and the old package could not be put back", {
              why: messageOf(error),
              rollback: messageOf(rollback),
              previous,
            });
            return true;
          }
        }
        log("ERROR", "the update swap failed", { why: messageOf(error) });
      }
      // Exit non-zero either way: systemd restarts the service into whatever folder now holds the package.
      return true;
    },
  };

  /** Starts a run when one is not in flight; the run's end re-kicks, so a check that arrived in the gap is answered. */
  function kick(): void {
    if (checking !== null || waiters.length === 0) return;
    checking = runCheck().finally(() => {
      checking = null;
      kick();
    });
  }

  return updater;
}
