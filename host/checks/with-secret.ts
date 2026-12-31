/**
 * Commands that need something only the user knows. m4code asks for it on a card that shows the command, keeps it in memory,
 * and runs the command itself, so the agent never has it.
 *
 * `run_as_admin` gives a password to `sudo` alone. The command does not get it, so the agent may read what that prints.
 * On Windows the system asks for the administrator itself (`windows-admin.ts`).
 * `run_with_secret` gives a token or key to the command, which could print it in any form. The agent hears only how it ended.
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { type Deferred, Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { at, list, text } from "../base/json.ts";
import { charCount } from "../base/text.ts";
import type { Host } from "../host.ts";
import { findExecutable } from "../platform/find.ts";
import { distill } from "./distill.ts";
import { CANCELLED, execute, resolveFolder } from "./checks.ts";
import { runElevated } from "./windows-admin.ts";

/** By its full path: an agent can put a `sudo` of its own in a folder on the `PATH`. */
const SUDO = "/usr/bin/sudo";
/**
 * How sudo gets the password from its input. On a Mac whose sudo takes Touch ID, `-S` would first wait for a finger on
 * that Mac, though the user may be answering from a phone; with a helper program (`-A`) it does not. The helper has sudo's
 * own input, so `cat -` hands the password on, and `-p` is what makes that `-`.
 */
export const passwordArgs = (platform: NodeJS.Platform): readonly string[] => (platform === "darwin" ? ["-A", "-p", "-"] : ["-S", "-p", ""]);
const HELPER = { SUDO_ASKPASS: "/bin/cat" };
/**
 * What sudo starts. It drops the input the password came through before the command exists, since sudo leaves the password
 * unread when its rules ask for none. Then it says that sudo let it in, which tells a refusal from a command that failed.
 */
const INNER = 'exec </dev/null; printf "%s\\n" "$0"; exec "$@"';
const MAX_COMMAND = 4_000;
const MAX_LABEL = 80;
const MAX_REASON = 500;
/** Would show the user another command than the one that runs. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const REFUSED =
  "sudo did not accept the password, or this user may not use sudo. The command did not run. Tell the user, and call run_as_admin again only if they want another try.";
const NOT_SHOWN = "What it printed is not shown, since it had the secret. Never look for the secret in files, logs or settings it may have written.";
const LEFT_RUNNING = "It may still be running as administrator: m4code has no right to stop it.";

/** The command as one line a shell would read back as the same words. */
export const shownCommand = (words: readonly string[]): string =>
  words.map((word) => ((process.platform === "win32" ? /^[\w@%+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** The words of `args.command`, or why they cannot be run. */
function commandOf(args: unknown): readonly string[] | Failure {
  const given = list(at(args, "command"));
  const words = given.flatMap((word) => text(word) ?? []);
  const program = words[0]?.trim();
  if (!program || words.length !== given.length) return failure("Give `command` as a list of words, the program first.");
  if (program.startsWith("-") || /(^|[\\/])sudo(\.exe)?$/i.test(program)) return failure("Leave sudo and its options out of `command`: run_as_admin adds sudo itself.");
  if (words.some((word) => UNSEEN.test(word))) return failure("`command` holds a character the user could not see.");
  if (charCount(shownCommand(words)) > MAX_COMMAND) return failure("`command` is too long for the user to check. Split it, or put it in a script they can read.");
  return words;
}

export interface SecretAsked {
  readonly title: string;
  readonly reason: string;
  /** Exactly what will run. */
  readonly command: string;
  readonly folder: string;
  /** Whether sudo alone gets what the user types, rather than the command. */
  readonly admin: boolean;
}

export interface SecretNeeds {
  /** Shows the card and waits for what the user types; fails with the words for the agent when nothing comes. */
  readonly ask: (asked: SecretAsked, patienceMs: number) => Effect.Effect<string, Failure>;
  /** Asks whether the command may run, where the system then asks for the password itself. */
  readonly approve: (asked: SecretAsked, patienceMs: number) => Effect.Effect<void, Failure>;
  readonly sudo?: string | undefined;
  readonly platform?: NodeJS.Platform;
}

/** The program by its full path, looked for as the user's own shell would, or from the command's folder when it names one. */
const programOf = (program: string, folder: string): Effect.Effect<string, Failure> =>
  Effect.flatMap(findExecutable(/[\\/]/.test(program) ? resolve(folder, program) : program), (found) =>
    found === null ? Effect.fail(failure(`${program} was not found, so nothing ran.`)) : Effect.succeed(found),
  );

/** The folder a call may run in now, or why it may not run. */
const mayRun = (host: Host, asking: string, args: unknown, tool: string) =>
  Effect.gen(function* () {
    const thread = host.db.thread(asking);
    if (thread === null) return yield* failure("m4code doesn't know this session.");
    if ((thread.permission ?? host.settings.current.new_session.permission_mode ?? "read-only") === "read-only") {
      return yield* failure(`${tool} cannot execute commands in ReadOnly mode.`);
    }
    return yield* resolveFolder(host, thread.cwd, text(at(args, "cwd"))?.trim() || null);
  });

/** Checks a call, shows its card, and answers with what the user typed once the command may run. */
const allowed = <A>(
  host: Host,
  ask: (asked: SecretAsked, patienceMs: number) => Effect.Effect<A, Failure>,
  asking: string,
  args: unknown,
  deadline: number,
  tool: string,
  card: (command: string) => Pick<SecretAsked, "title" | "command" | "admin">,
  resolveProgram = false,
) =>
  Effect.gen(function* () {
    const reason = text(at(args, "reason"))?.trim();
    if (!reason || UNSEEN.test(reason) || charCount(reason) > MAX_REASON) return yield* failure("Give a short, plain `reason`.");
    const raw = commandOf(args);
    if (raw instanceof Error) return yield* raw;
    const folder = yield* mayRun(host, asking, args, tool);
    // Resolve before showing the card so the user sees the exact executable that will run.
    const words = resolveProgram ? ([yield* programOf(raw[0]!, folder), ...raw.slice(1)] as const) : raw;
    const command = shownCommand(words);
    // Half the time is the user's, so that the command always has the other half.
    const secret = yield* ask({ reason, folder, ...card(command) }, (deadline - Date.now()) / 2);
    // The card can stay open for a while. By now the session may be read-only, or the folder it named another one.
    if ((yield* mayRun(host, asking, args, tool)) !== folder) return yield* failure("The folder changed while the card was open. The command did not run.");
    return { words, command, folder, secret };
  });

const runAsWindowsAdmin = (host: Host, needs: SecretNeeds, asking: string, args: unknown, deadline: number, stop: Deferred.Deferred<void>): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const { words, command, folder } = yield* allowed(host, needs.approve, asking, args, deadline, "run_as_admin", (command) => ({
      title: "Run a command as administrator?",
      command,
      admin: true,
    }), true);
    const [program, ...rest] = words as [string, ...string[]];
    const started = Date.now();
    const ran = yield* runElevated(program, rest, { cwd: folder, timeoutMs: Math.max(deadline - started, 0), stop }).pipe(
      Effect.mapError((error) => (error.message === CANCELLED ? failure(`The call was cancelled. ${LEFT_RUNNING}`) : error)),
    );
    const report = distill(command, null, ran.raw, ran.code, Date.now() - started, null, ran.timedOut);
    return ran.timedOut ? `${report}\n${LEFT_RUNNING}` : report;
  });

const runAsUnixAdmin = (host: Host, needs: SecretNeeds, asking: string, args: unknown, deadline: number, stop: Deferred.Deferred<void>): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const { words, command, folder, secret } = yield* allowed(host, needs.ask, asking, args, deadline, "run_as_admin", (command) => ({
      title: "Password needed to run a command as administrator",
      command: `sudo ${command}`,
      admin: true,
    }));
    const mark = randomUUID();
    const started = Date.now();
    // `-k`: a password sudo still remembers from elsewhere does not stand in for the user's answer, and this one is not remembered.
    const ran = yield* execute(needs.sudo ?? SUDO, ["-k", ...passwordArgs(needs.platform ?? process.platform), "--", "/bin/sh", "-c", INNER, mark, ...words], {
      cwd: folder,
      timeoutMs: Math.max(deadline - started, 0),
      stop,
      env: HELPER,
      input: `${secret}\n`,
    }).pipe(Effect.mapError((error) => (error.message === CANCELLED ? failure(`The call was cancelled. ${LEFT_RUNNING}`) : error)));
    // A sudo that gives the command a terminal of its own (`use_pty`) ends its lines as a terminal does.
    const raw = ran.raw.replaceAll("\r\n", "\n");
    const from = raw.indexOf(`${mark}\n`);
    if (from < 0) return yield* failure(ran.timedOut ? `sudo did not finish in time. ${LEFT_RUNNING}` : REFUSED);
    const printed = raw.slice(from + mark.length + 1);
    const told = distill(command, null, printed, ran.code, Date.now() - started, null, ran.timedOut);
    // The command never had it, but could have found the same text elsewhere. The words don't say why nothing is shown,
    // which would confirm a guess.
    const report = printed.includes(secret) || told.includes(secret) ? `It ended with exit code ${ran.code}. m4code can't show what it printed.` : told;
    return ran.timedOut ? `${report}\n${LEFT_RUNNING}` : report;
  });

export const runAsAdmin: typeof runAsUnixAdmin = (host, needs, ...call) =>
  ((needs.platform ?? process.platform) === "win32" ? runAsWindowsAdmin : runAsUnixAdmin)(host, needs, ...call);

export const runWithSecret = (host: Host, needs: SecretNeeds, asking: string, args: unknown, deadline: number, stop: Deferred.Deferred<void>): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const label = text(at(args, "label"))?.trim();
    if (!label || UNSEEN.test(label) || charCount(label) > MAX_LABEL) return yield* failure("Give a short `label` that says what the secret is.");
    const rawEnv = at(args, "env");
    let variable: string | null = null;
    if (rawEnv !== undefined && rawEnv !== null) {
      const name = text(rawEnv);
      if (name === null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return yield* failure("`env` must be the name of an environment variable.");
      variable = name;
    }
    const { words, folder, secret } = yield* allowed(host, needs.ask, asking, args, deadline, "run_with_secret", (command) => ({
      title: `Secret needed: ${label}`,
      command: variable === null ? command : `${variable}=•••••• ${command}`,
      admin: false,
    }), true);
    // No system takes one in a variable, and what refuses it repeats the value.
    if (secret.includes("\0")) return yield* failure("What the user typed holds a character no command can take. The command did not run.");
    const [program, ...rest] = words as [string, ...string[]];
    const ran = yield* execute(program, rest, {
      cwd: folder,
      timeoutMs: Math.max(deadline - Date.now(), 0),
      stop,
      // In the one place or the other. The input is closed after it, so that a command that wants more ends.
      ...(variable === null ? { input: secret } : { env: { [variable]: secret } }),
      // Not even with the key masked: a command can print it encoded, split or reversed.
      quiet: true,
      // Never the error's own words, which can repeat what the program was started with.
    }).pipe(Effect.mapError((error) => failure(error.message === CANCELLED ? "The call was cancelled, and its command stopped." : "The command could not be started.")));
    if (ran.timedOut) return yield* failure(`It did not finish in time, and was stopped. ${NOT_SHOWN}`);
    return ran.code === 0 ? `It worked (exit code 0). ${NOT_SHOWN}` : yield* failure(`It failed with exit code ${ran.code}. ${NOT_SHOWN}`);
  });
