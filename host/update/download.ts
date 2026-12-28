/** Finds a newer release and fetches it, checked, into memory: nothing unverified is ever written to disk. */
import { newerRelease, type Release } from "./manifest.ts";
import { Verifier } from "./minisign.ts";

/** A download that receives nothing for this long is given up. */
export const STALL_MS = 60_000;
const CHECK_MS = 30_000;
const MAX_BYTES = 1024 * 1024 * 1024;

export interface UpdateSource {
  readonly endpoint: string;
  readonly publicKey: string;
  readonly current: string;
  readonly targets: readonly string[];
  readonly fetch: typeof fetch;
  /** A trial feed on this machine may name a download on this machine. */
  readonly loopback?: boolean;
  readonly stallMs?: number;
}

export interface Downloaded {
  readonly release: Release;
  readonly bytes: Buffer;
}

export async function findRelease(source: UpdateSource): Promise<Release | null> {
  const response = await source.fetch(source.endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(CHECK_MS) });
  if (response.status === 204) return null;
  if (!response.ok) throw new Error(`Could not check for updates: the server answered ${response.status}.`);
  return newerRelease(await response.json(), source.current, source.targets, source.loopback);
}

/** The body's parts. A connection that breaks says so in words, not only in Chromium's error code. */
async function* arriving(body: AsyncIterable<Uint8Array>, given: AbortSignal): AsyncGenerator<Uint8Array> {
  try {
    yield* body;
  } catch (error) {
    // Given up on purpose: the reason already says why.
    if (given.aborted) throw error;
    throw new Error(`The download was interrupted. Try again. (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
}

export async function downloadRelease(source: UpdateSource, release: Release): Promise<Downloaded> {
  const verifier = new Verifier(source.publicKey, release.signature);
  const controller = new AbortController();
  const stallMs = source.stallMs ?? STALL_MS;
  const stalled = () => controller.abort(new Error("The download stopped arriving. Try again."));
  let timer = setTimeout(stalled, stallMs);
  try {
    const response = await source.fetch(release.url, { headers: { accept: "application/octet-stream" }, signal: controller.signal });
    if (!response.ok || response.body === null) throw new Error(`The download failed: the server answered ${response.status}.`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of arriving(response.body as AsyncIterable<Uint8Array>, controller.signal)) {
      clearTimeout(timer);
      timer = setTimeout(stalled, stallMs);
      size += part.length;
      if (size > MAX_BYTES) throw new Error("The download is far larger than m4code.");
      verifier.update(part);
      parts.push(part);
    }
    verifier.finish(release.version);
    return { release, bytes: Buffer.concat(parts) };
  } finally {
    clearTimeout(timer);
    // Also lets go of the connection when something above failed.
    controller.abort();
  }
}
