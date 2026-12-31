// What the suite drives: the host under test, the fake agent, and an environment that keeps both away from the real
// user's folders, accounts and network.
//
//   M4CODE_HOST            which host is under test: `node` (default, the TypeScript host) or `rust` (the reference).
//                          It picks what is run and, where the two differ on purpose, what is expected (differences.test.ts).
//   M4CODE_HOST_BIN        the Rust host: a program, or a JSON array of program and arguments. Required for `rust`.
//   M4CODE_HOST_MAIN       the Node host's entry point, run with this Node. Default: host/main.ts.
//   M4CODE_FAKE_AGENT      `ts` (default) or `rust`.
//   M4CODE_FAKE_AGENT_BIN  the Rust fake agent. Required for `rust`.
//   M4CODE_FAKE_AGENT_TS   the TypeScript fake agent, for trying a changed copy.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const windows = process.platform === "win32";

const TS_FAKE = process.env.M4CODE_FAKE_AGENT_TS ?? resolve(import.meta.dirname, "../../fake-agent/fake-agent.ts");

export type HostKind = "rust" | "node";

function hostKind(): HostKind {
  const set = process.env.M4CODE_HOST ?? "node";
  if (set !== "rust" && set !== "node") throw new Error(`M4CODE_HOST is rust or node, not ${set}`);
  return set;
}

/** A Rust reference program's path, named by the environment because it does not ship with this checkout. */
function reference(name: string): string {
  const set = process.env[name];
  if (set === undefined || set === "") throw new Error(`${name} must name the Rust reference program`);
  return set;
}

export const HOST: HostKind = hostKind();

export function hostCommand(): string[] {
  if (HOST === "node") return [process.execPath, resolve(process.env.M4CODE_HOST_MAIN ?? resolve(import.meta.dirname, "../../../host/main.ts"))];
  const set = reference("M4CODE_HOST_BIN");
  return set.startsWith("[") ? (JSON.parse(set) as string[]) : [set];
}

/** `M4CODE_ACP_SERVER`: a path, or a command split on spaces, so `node` is named bare and found on the PATH. */
export function fakeAgent(): string {
  if ((process.env.M4CODE_FAKE_AGENT ?? "ts") !== "ts") return reference("M4CODE_FAKE_AGENT_BIN");
  if (/\s/.test(TS_FAKE)) throw new Error("The TypeScript fake agent's path must hold no spaces: " + TS_FAKE);
  return `node ${TS_FAKE}`;
}

let git: string | undefined;
/** The folder of the `git` the host and the tests share. */
function gitDir(): string {
  if (git === undefined) {
    const found = execFileSync(windows ? "where" : "which", [windows ? "git" : "git"], { encoding: "utf8" })
      .split(/\r?\n/).filter(Boolean);
    git = dirname(found.find((path) => /[\\/]cmd[\\/]git\.exe$/i.test(path)) ?? found[0]);
  }
  return git;
}

export type Folders = {
  root: string;
  data: string;
  home: string;
  /** A git repository inside `home`, where a host may work without being told about it. */
  work: string;
  fake: string;
};

/**
 * The reference on Windows ignores USERPROFILE for the home folder: it asks for the known folders, which it finds only
 * when the AppData folders under USERPROFILE exist, and then answers with the real user's profile. So they are left out
 * by default, and the host has no home it could write to. `home: true` is for the few read-only checks that need one.
 */
export function makeFolders(root: string, home = false): Folders {
  const folders = {
    root,
    data: join(root, "data"),
    home: join(root, "home"),
    work: join(root, "home", "work"),
    fake: join(root, "fake"),
  };
  const appData = home || !windows ? ["Roaming", "Local"].map((d) => join(folders.home, "AppData", d)) : [];
  for (const dir of [folders.data, folders.work, folders.fake, ...appData]) {
    mkdirSync(dir, { recursive: true });
  }
  return folders;
}

/**
 * The host's whole environment, built from nothing: home, config and credential folders are temporary; the PATH holds
 * only Node, git and the system; and every outbound request goes to a proxy nobody listens on.
 */
export function hostEnv(folders: Folders, extra: Record<string, string> = {}): Record<string, string> {
  const { home } = folders;
  // `PSModuleAnalysisCachePath` is where GitHub's Windows runners keep PowerShell's index of their many modules. A host
  // without it starts a PowerShell that reads every one of them again, for 11 to 30 s alone and for minutes beside the
  // other hosts', which starves whatever else the suite runs.
  const kept = ["PSModuleAnalysisCachePath", "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "LANG"];
  const env: Record<string, string> = {};
  for (const key of kept) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  const system = windows
    ? [`${env.SystemRoot}\\System32`, env.SystemRoot, `${env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`]
    : ["/usr/bin", "/bin"];
  const dead = "http://127.0.0.1:9";
  return {
    ...env,
    PATH: [dirname(process.execPath), gitDir(), ...system].join(windows ? ";" : ":"),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    ...(windows ? {} : { SHELL: "/bin/bash" }),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    // Never the real Hex folders, whose captures a host would send on.
    HEX_APPLICATION_SUPPORT_DIR: join(home, "hex"),
    GH_CONFIG_DIR: join(home, ".gh"),
    GH_TOKEN: "contract-suite-no-token",
    HTTP_PROXY: dead,
    HTTPS_PROXY: dead,
    ALL_PROXY: dead,
    NO_PROXY: "127.0.0.1,localhost",
    // Node's own `fetch` and `http` read the proxy variables only when asked to.
    NODE_USE_ENV_PROXY: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Contract",
    GIT_AUTHOR_EMAIL: "contract@example.invalid",
    GIT_COMMITTER_NAME: "Contract",
    GIT_COMMITTER_EMAIL: "contract@example.invalid",
    M4CODE_DATA_DIR: folders.data,
    // One for every test host. In each new data folder a host run from source, as here, would compile hundreds of
    // modules again, and writing those out blocks it for about 2 s just as its first client connects. The bundled host
    // a user runs has few enough files to take under 0.1 s.
    M4CODE_COMPILE_CACHE: join(tmpdir(), "m4code-contract-compile-cache"),
    M4CODE_HOST_NAME: "contract-host",
    M4CODE_ACP_SERVER: fakeAgent(),
    FAKE_AGENT_STATE: folders.fake,
    ...extra,
  };
}
