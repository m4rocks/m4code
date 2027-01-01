import { statSync } from "node:fs";
import { isIPv4 } from "node:net";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { at, list, text } from "../base/json.ts";
import { DEV } from "../datadir.ts";
import { childEnv, run } from "../platform/command.ts";
import { findExecutable, which } from "../platform/find.ts";

/**
 * The port the host takes on the tailnet, and serves HTTPS on through `tailscale serve`, so other machines and hosted web
 * clients have a stable address. A dev build has its own: the serve setting is the machine's, so sharing the port would
 * point the installed app's address at the dev host. A packaged spike is a packaged build, not a debug build, so it
 * uses the release port like the Rust host's release binary does.
 */
export const tailnetPort = (dev: boolean): number => (dev ? 8735 : 8734);
export const TAILNET_PORT = tailnetPort(DEV);

/**
 * The same two rules as the Rust host's `start`: a loopback host puts a listener on the tailnet while
 * `tailscale_serve` is on, regardless of `M4CODE_ACP_SERVER`; `tailscale serve` is skipped whenever
 * `M4CODE_ACP_SERVER` is set (even empty or pointing at a missing program), so fake-agent demos never repoint the
 * machine's tailnet address.
 */
export const exposesOnTailnet = (loopback: boolean, tailscaleServe: boolean): boolean => loopback && tailscaleServe;
export const servesTailnetHttps = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env["M4CODE_ACP_SERVER"] === undefined && env["M4CODE_NO_TAILSCALE"] === undefined;
export const tailnetPlan = (
  loopback: boolean,
  tailscaleServe: boolean,
  env: Readonly<Record<string, string | undefined>>,
): { readonly listen: boolean; readonly https: boolean } => {
  const listen = exposesOnTailnet(loopback, tailscaleServe);
  return { listen, https: listen && servesTailnetHttps(env) };
};

/** Whether Tailscale is there, connected, and what it calls this machine. */
export interface TailscaleInfo {
  readonly installed: boolean;
  readonly connected: boolean;
  readonly ipv4: string | null;
  readonly dnsName: string | null;
}

const ABSENT: TailscaleInfo = { installed: false, connected: false, ipv4: null, dnsName: null };

/** An app started from Finder has a minimal PATH, and `Tailscale.app` brings its own command. */
const FALLBACKS: readonly string[] =
  process.platform === "darwin"
    ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
    : process.platform === "win32"
      ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
      : [];

export function locateIn(onPath: string | null, fallbacks: readonly string[]): string | null {
  return onPath ?? fallbacks.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile()) ?? null;
}

const locate: Effect.Effect<string | null> = Effect.suspend(() => {
  const found = locateIn(which("tailscale"), FALLBACKS);
  return found === null ? findExecutable("tailscale") : Effect.succeed(found);
});

/** Without a terminal, the command inside `Tailscale.app` starts the app instead unless it is told to be a command. */
const environment = () => childEnv(process.platform === "darwin" ? { TAILSCALE_BE_CLI: "1" } : {});

export const isTailnetIp = (ip: string): boolean => {
  const [a, b] = ip.split(".").map(Number);
  return isIPv4(ip) && a === 100 && b !== undefined && b >= 64 && b < 128;
};

export function readStatus(status: unknown): Omit<TailscaleInfo, "installed"> {
  const running = at(status, "BackendState") === "Running";
  const online = at(status, "Self", "Online");
  const dnsName = (text(at(status, "Self", "DNSName")) ?? "").trim().replace(/\.+$/, "");
  const ips = list(at(status, "Self", "TailscaleIPs")).flatMap((ip) => (typeof ip === "string" ? [ip.trim()] : []));
  return {
    connected: running && (typeof online === "boolean" ? online : running),
    ipv4: ips.find(isTailnetIp) ?? null,
    dnsName: dnsName === "" ? null : dnsName,
  };
}

export const tailscaleInfo: Effect.Effect<TailscaleInfo> = Effect.gen(function* () {
  const program = yield* locate;
  if (program === null) return ABSENT;
  const installed: TailscaleInfo = { ...ABSENT, installed: true };
  const said = yield* Effect.orElseSucceed(run(program, ["status", "--json"], { env: environment() }), () => null);
  if (said === null || said.code !== 0) return installed;
  try {
    return { installed: true, ...readStatus(JSON.parse(said.stdout.toString("utf8"))) };
  } catch {
    return installed;
  }
});

/**
 * Put `tailscale serve` in front of the host's own listener, so web clients on HTTPS, Safari and Chrome on phones among
 * them, get a certificate they trust, on a port that collides with nothing on 443. Answers the address it serves on.
 */
export const serveHttps = (localPort: number, dnsName: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    if (!servesTailnetHttps(process.env)) return yield* failure("Tailscale HTTPS is disabled in this environment.");
    const program = yield* locate;
    if (program === null) return yield* failure("Could not find the tailscale CLI.");
    const said = yield* run(program, ["serve", "--bg", `--https=${TAILNET_PORT}`, `http://127.0.0.1:${localPort}`], { env: environment() }).pipe(
      Effect.mapError((error) => failure(`Could not run tailscale serve: ${error.message}`, error)),
    );
    if (said.code === 0) return `https://${dnsName}:${TAILNET_PORT}`;
    const words = [said.stderr, said.stdout].map((output) => output.toString("utf8").trim()).find((output) => output !== "");
    return yield* failure(words ?? "tailscale serve exited with an error");
  });
