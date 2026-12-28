/** `latest.json`, the feed releases are announced in. It is not signed: only what a signature covers is trusted. */

export interface Release {
  readonly version: string;
  readonly url: string;
  readonly signature: string;
}

/** The CPU name the feed targets use, shared by the desktop and server target names. */
const cpuName = (arch: string): string => (arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch);

/** The manifest's names for this machine, the more exact one first, as Tauri looks them up. */
export function targetsFor(platform: NodeJS.Platform, arch: string): string[] {
  const cpu = cpuName(arch);
  if (platform === "win32") return [`windows-${cpu}-nsis`, `windows-${cpu}`];
  if (platform === "darwin") return [`darwin-${cpu}-app`, `darwin-${cpu}`];
  return [];
}

/**
 * The feed target of a headless Linux server package. The desktop path keeps returning [] for Linux, so the server
 * names its own target and looks only for it in the feed.
 */
export function serverTarget(arch: string = process.arch): string {
  return `linux-${cpuName(arch)}-server`;
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(version: string): { numbers: number[]; pre: string[] } {
  const found = VERSION.exec(version);
  if (found === null) throw new Error(`"${version}" is not a version.`);
  return { numbers: [found[1]!, found[2]!, found[3]!].map(Number), pre: found[4]?.split(".") ?? [] };
}

/** Semantic version order: negative when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (left.numbers[i] !== right.numbers[i]) return left.numbers[i]! - right.numbers[i]!;
  // A release comes after all its prereleases.
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const [x, y] = [left.pre[i]!, right.pre[i]!];
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return left.pre.length - right.pre.length;
}

/**
 * The newer release for this machine, or null when there is none. Throws for a manifest that cannot be read. Downloads
 * are over HTTPS; `loopback` also takes one from this machine, for a trial feed. Either way the signature decides.
 */
export function newerRelease(manifest: unknown, current: string, targets: readonly string[], loopback = false): Release | null {
  const feed = manifest as { version?: unknown; platforms?: Record<string, { url?: unknown; signature?: unknown }> } | null;
  if (typeof feed?.version !== "string") throw new Error("The update feed has no version.");
  if (compareVersions(feed.version, current) <= 0) return null;
  for (const target of targets) {
    const entry = feed.platforms?.[target];
    if (typeof entry?.url === "string" && typeof entry.signature === "string") {
      if (!entry.url.startsWith("https://") && !(loopback && entry.url.startsWith("http://127.0.0.1:"))) throw new Error("The update feed names a download that is not over HTTPS.");
      return { version: feed.version.replace(/^v/, ""), url: entry.url, signature: entry.signature };
    }
  }
  throw new Error(`The update feed has no download for this machine (${targets.join(", ")}).`);
}
