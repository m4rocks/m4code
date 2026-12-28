/** Client for the `skills.sh` directory and installer for `SKILL.md` packages hosted on GitHub. */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { Clock, Effect } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { count, isObject, text } from "../base/json.ts";
import { byteLength } from "../base/text.ts";
import { VERSION } from "../base/version.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import type { InstalledSkill } from "../store/settings.ts";
import { newId } from "../store/store.ts";
import {
  type CatalogEntry,
  catalogStatus,
  compareLex,
  eqIgnoreAsciiCase,
  folderName,
  parseFrontmatter,
  validSkillName,
  validSource,
} from "./skills.ts";

export { folderName, type CatalogEntry };

const SKILLS_SH_POPULAR = "https://skills.sh/api/skills/all-time/0";
const SKILLS_SH_SEARCH = "https://skills.sh/api/search";
export const MAX_FILES_PER_SKILL = 100;
export const MAX_BYTES_PER_FILE = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

export interface HttpResponse {
  readonly status: number;
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
}

/** Network transport for `skills.sh` and GitHub downloads. Default uses `fetch` with a 20s timeout and 5 MiB cap. */
export interface RegistryHttp {
  readonly get: (url: string, headers: Readonly<Record<string, string>>) => Effect.Effect<HttpResponse, Failure>;
}

const HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": `m4code/${VERSION}`,
  Accept: "application/json, text/plain, */*",
};

export const defaultRegistryHttp: RegistryHttp = {
  get: (url, headers) =>
    Effect.callback<HttpResponse, Failure>((resume) => {
      const controller = new AbortController();
      fetch(url, { headers, signal: controller.signal })
        .then((response) => {
          const body = response.body ?? new Uint8Array(0);
          resume(Effect.succeed({ status: response.status, body }));
        })
        .catch((error: unknown) => {
          resume(Effect.fail(failure(`Network request failed: ${messageOf(error)}`, error)));
        });
      return Effect.sync(() => controller.abort());
    }),
};

const readLimitedBody = (body: Uint8Array | ReadableStream<Uint8Array>, limit: number): Effect.Effect<Uint8Array, Failure> => {
  if (body instanceof Uint8Array) {
    return body.byteLength > limit
      ? Effect.fail(failure(`Reading response failed: response exceeded ${limit} bytes`))
      : Effect.succeed(body);
  }
  return Effect.tryPromise({
    try: async () => {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) {
            await reader.cancel();
            throw new Error(`response exceeded ${limit} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    },
    catch: (error) => failure(`Reading response failed: ${messageOf(error)}`, error),
  });
};

const getBytes = (url: string, http: RegistryHttp): Effect.Effect<readonly [status: number, body: Uint8Array], Failure> =>
  http
    .get(url, HEADERS)
    .pipe(
      Effect.flatMap((response) => Effect.map(readLimitedBody(response.body, MAX_BYTES_PER_FILE), (body) => [response.status, body] as const)),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT_MS,
        orElse: () => Effect.fail(failure("Network request failed: timed out after 20s")),
      }),
    );

function decodeCatalogEntries(raw: Uint8Array): CatalogEntry[] {
  const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
  if (!isObject(parsed)) throw new Error("expected JSON object");
  const list = parsed["skills"];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error("expected `skills` array");
  return list.map((item) => {
    if (!isObject(item)) throw new Error("expected skill entry object");
    const source = text(item["source"]);
    const skillId = text(item["skillId"]);
    const name = text(item["name"]);
    if (source === null || skillId === null || name === null) throw new Error("missing required skill entry fields");
    const installsRaw = item["installs"];
    const installs = installsRaw === undefined ? 0 : count(installsRaw);
    if (installs === null) throw new Error("invalid `installs` count");
    const officialRaw = item["isOfficial"];
    if (officialRaw !== undefined && typeof officialRaw !== "boolean") throw new Error("invalid `isOfficial` flag");
    return { source, skillId, name, installs, isOfficial: officialRaw ?? false };
  });
}

function decodeGitTreeBlobs(raw: Uint8Array): string[] {
  const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
  if (!isObject(parsed)) throw new Error("expected JSON object");
  const tree = parsed["tree"];
  if (tree === undefined) return [];
  if (!Array.isArray(tree)) throw new Error("expected `tree` array");
  const blobs: string[] = [];
  for (const item of tree) {
    if (!isObject(item)) throw new Error("expected tree entry object");
    const path = text(item["path"]);
    const kind = text(item["type"]);
    if (path === null || kind === null) throw new Error("missing tree entry fields");
    if (kind === "blob") blobs.push(path);
  }
  return blobs;
}

const OID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The OID `HEAD` points at in a git smart-HTTP ref advertisement (protocol v0 pkt-lines), the response
 * `git ls-remote` parses. GitHub serves this endpoint with `Cache-Control: no-cache`, so unlike the API and
 * the raw file host it always names the current revision, even right after a push.
 */
export function headFromRefAdvertisement(body: Uint8Array): string {
  const text = Buffer.from(body).toString("latin1");
  let pos = 0;
  const pktLine = (): string | null => {
    const raw = text.slice(pos, pos + 4);
    if (raw.length < 4 || !/^[0-9a-fA-F]{4}$/.test(raw)) throw new Error("truncated or malformed pkt-line length");
    const length = parseInt(raw, 16);
    pos += 4;
    if (length <= 2) return null; // flush (0000), delimiter (0001), response-end (0002)
    if (length < 4) throw new Error("malformed pkt-line length");
    if (pos + length - 4 > text.length) throw new Error("truncated pkt-line payload");
    const payload = text.slice(pos, pos + length - 4);
    pos += length - 4;
    return payload;
  };

  const banner = pktLine();
  if (banner === null || !banner.startsWith("# service=")) throw new Error("missing service banner");
  if (pktLine() !== null) throw new Error("expected a flush packet after the service banner");

  for (;;) {
    const record = pktLine();
    if (record === null) break; // the flush that ends the advertisement
    const space = record.indexOf(" ");
    if (space < 0) throw new Error("malformed ref record");
    const oid = record.slice(0, space);
    const rest = record.slice(space + 1);
    const end = rest.search(/[\0\n]/);
    const ref = end < 0 ? rest : rest.slice(0, end);
    if (ref !== "HEAD") continue;
    if (!OID_PATTERN.test(oid)) throw new Error(`malformed HEAD oid “${oid}”`);
    if (/^0+$/.test(oid)) throw new Error("the repository has no commits yet");
    return oid;
  }
  throw new Error("the ref advertisement does not name HEAD");
}

const fetchSkills = (url: string, what: string, http: RegistryHttp): Effect.Effect<CatalogEntry[], Failure> =>
  Effect.gen(function* () {
    const [status, body] = yield* getBytes(url, http);
    if (status !== 200) return yield* failure(`${what} returned HTTP ${status}`);
    return yield* Effect.try({
      try: () => decodeCatalogEntries(body),
      catch: (error) => failure(`Unexpected response from skills.sh: ${messageOf(error)}`, error),
    });
  });

/** Top popular skills from `skills.sh`. */
export const popular = (http: RegistryHttp = defaultRegistryHttp): Effect.Effect<CatalogEntry[], Failure> =>
  fetchSkills(SKILLS_SH_POPULAR, "skills.sh", http);

/** Search `skills.sh` by query, or list skills directly from a GitHub `owner/repo` when the query has that shape. */
export const search = (query: string, http: RegistryHttp = defaultRegistryHttp): Effect.Effect<CatalogEntry[], Failure> =>
  Effect.gen(function* () {
    const q = query.trim();
    if (q === "") return yield* popular(http);
    if (validSource(q)) {
      const fromRepo = yield* listRepoSkills(q, http).pipe(Effect.orElseSucceed(() => [] as CatalogEntry[]));
      if (fromRepo.length > 0) return fromRepo;
    }
    if (byteLength(q) < 2) return yield* failure("Type at least 2 characters to search skills.sh.");
    return yield* fetchSkills(`${SKILLS_SH_SEARCH}?q=${percentEncode(q)}&limit=30`, "skills.sh search", http);
  });

/** The commit `HEAD` currently points at, resolved through GitHub's ref discovery so a fresh push is seen at once. */
export const resolveHead = (source: string, http: RegistryHttp): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const url = `https://github.com/${source}/info/refs?service=git-upload-pack`;
    const [status, body] = yield* getBytes(url, http);
    if (status !== 200) return yield* failure(`GitHub returned HTTP ${status} for ${source}`);
    return yield* Effect.try({
      try: () => headFromRefAdvertisement(body),
      catch: (error) => failure(`Unexpected response from GitHub: ${messageOf(error)}`, error),
    });
  });

const fetchRepoBlobs = (source: string, revision: string, http: RegistryHttp): Effect.Effect<string[], Failure> =>
  Effect.gen(function* () {
    const url = `https://api.github.com/repos/${source}/git/trees/${revision}?recursive=1`;
    const [status, body] = yield* getBytes(url, http);
    if (status !== 200) return yield* failure(`GitHub returned HTTP ${status} for ${source}`);
    return yield* Effect.try({
      try: () => decodeGitTreeBlobs(body),
      catch: (error) => failure(`Unexpected response from GitHub: ${messageOf(error)}`, error),
    });
  });

/** Discover every `SKILL.md` inside a GitHub `owner/repo` via the Git Trees API. */
export const listRepoSkills = (source: string, http: RegistryHttp = defaultRegistryHttp): Effect.Effect<CatalogEntry[], Failure> =>
  Effect.gen(function* () {
    if (!validSource(source)) return yield* failure(`Invalid GitHub repository “${source}”.`);
    const revision = yield* resolveHead(source, http);
    const paths = yield* fetchRepoBlobs(source, revision, http);
    return entriesFromTree(source, paths);
  });

/** The folder a `SKILL.md` sits in, `""` for the repository root; `null` for any other file. */
function packageDir(path: string): string | null {
  if (path === "SKILL.md") return "";
  return path.endsWith("/SKILL.md") ? path.slice(0, -"/SKILL.md".length) : null;
}

function repoName(source: string): string {
  const slash = source.indexOf("/");
  return slash < 0 ? source : source.slice(slash + 1);
}

/** Build catalog entries for every `SKILL.md` found in a repository's file list. */
export function entriesFromTree(source: string, blobPaths: readonly string[]): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const path of blobPaths) {
    const dir = packageDir(path);
    if (dir === null) continue;
    const last = dir.slice(dir.lastIndexOf("/") + 1);
    const id = last === "" ? repoName(source) : last;
    if (validSkillName(id)) {
      entries.push({ source, skillId: id, name: id, installs: 0, isOfficial: false });
    }
  }
  entries.sort((a, b) => compareLex(a.name, b.name));
  const deduped: CatalogEntry[] = [];
  for (const entry of entries) {
    if (deduped.length === 0 || deduped[deduped.length - 1]!.name !== entry.name) deduped.push(entry);
  }
  return deduped;
}

function slashCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text[i] === "/") count++;
  return count;
}

/**
 * Given a repo's blob paths and a `skillId`, find the directory containing the target `SKILL.md` and every safe
 * relative file path inside that directory. A `SKILL.md` at the root goes by the repository's name.
 */
export function locateSkillFiles(
  source: string,
  blobPaths: readonly string[],
  skillId: string,
): readonly [prefix: string, files: string[]] | null {
  const candidates: string[] = [];
  for (const path of blobPaths) {
    const dir = packageDir(path);
    if (dir !== null) candidates.push(dir);
  }
  if (candidates.length === 0) return null;

  const named = (dir: string): boolean => {
    const name = dir === "" ? repoName(source) : dir.slice(dir.lastIndexOf("/") + 1);
    return eqIgnoreAsciiCase(name, skillId);
  };
  const isStandard = (dir: string): boolean =>
    dir.startsWith("skills/") || dir.startsWith(".agents/skills/") || dir.includes("/skills/");

  // Prefer exact folder name match, favoring standard `skills/<id>` / `.agents/skills/<id>` paths and shallower dirs.
  candidates.sort((a, b) => {
    const exactDiff = Number(!named(a)) - Number(!named(b));
    if (exactDiff !== 0) return exactDiff;
    const stdDiff = Number(!isStandard(a)) - Number(!isStandard(b));
    if (stdDiff !== 0) return stdDiff;
    const depthDiff = slashCount(a) - slashCount(b);
    if (depthDiff !== 0) return depthDiff;
    return byteLength(a) - byteLength(b);
  });

  const chosen = candidates[0]!;
  if (!named(chosen) && candidates.length > 1) return null;

  // The root holds the repository's other packages too, which are not part of this one.
  const elsewhere = (path: string): boolean =>
    chosen === "" && candidates.some((dir) => dir !== "" && path.startsWith(`${dir}/`));

  const files: string[] = [];
  for (const path of blobPaths) {
    if (files.length >= MAX_FILES_PER_SKILL) break;
    if (elsewhere(path)) continue;
    let rel: string;
    if (chosen === "") {
      rel = path;
    } else {
      if (!path.startsWith(`${chosen}/`)) continue;
      rel = path.slice(chosen.length + 1);
    }
    if (isSafeRelPath(rel)) files.push(rel);
  }

  if (!files.includes("SKILL.md")) return null;
  return [chosen, files];
}

export function isSafeRelPath(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.startsWith("\\") || rel.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split(/[/\\]/);
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

const withStaging = <A>(
  storeRoot: string,
  use: (stagingDir: string) => Effect.Effect<A, Failure>,
): Effect.Effect<A, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const staging = join(storeRoot, `.staging-${newId()}`);
            await mkdir(staging, { recursive: true });
            return staging;
          },
          catch: (error) => failure(`Couldn't create staging folder: ${messageOf(error)}`, error),
        }),
        (staging) => Effect.promise(() => rm(staging, { recursive: true, force: true }).catch(() => undefined)),
      );
      return yield* use(dir);
    }),
  );

const placeStaged = (
  stagingDir: string,
  storeRoot: string,
  targetName: string,
  entry: CatalogEntry,
  skillMd: string,
): Effect.Effect<InstalledSkill, Failure> =>
  Effect.gen(function* () {
    const finalDir = join(storeRoot, targetName);
    yield* Effect.tryPromise({
      try: async () => {
        await rm(finalDir, { recursive: true, force: true });
        await rename(stagingDir, finalDir);
      },
      catch: (error) => failure(`${finalDir}: ${messageOf(error)}`, error),
    });
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return {
      name: targetName,
      source: entry.source,
      skill_id: entry.skillId,
      description: parseFrontmatter(skillMd)[1] ?? "",
      installed_at: nowSeconds,
    };
  });

const fetchRawFile = (source: string, revision: string, repoPath: string, http: RegistryHttp): Effect.Effect<Uint8Array, Failure> =>
  Effect.gen(function* () {
    const encodedPath = repoPath.split("/").map(percentEncode).join("/");
    const url = `https://raw.githubusercontent.com/${source}/${revision}/${encodedPath}`;
    const [status, bytes] = yield* getBytes(url, http);
    if (status !== 200) return yield* failure(`Downloading ${repoPath} returned HTTP ${status}`);
    return bytes;
  });

export const writeStaged = (staging: string, rel: string, bytes: Uint8Array): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    if (!isSafeRelPath(rel)) return yield* failure(`Refusing unsafe file path “${rel}”.`);
    const dst = resolve(staging, rel);
    if (!isSameOrUnder(dst, resolve(staging))) return yield* failure(`Refusing unsafe file path “${rel}”.`);
    const parent = dirname(dst);
    yield* Effect.tryPromise({
      try: () => mkdir(parent, { recursive: true }),
      catch: (error) => failure(`Couldn't create folder for ${rel}: ${messageOf(error)}`, error),
    });
    yield* Effect.tryPromise({
      try: () => writeFile(dst, bytes),
      catch: (error) => failure(`Couldn't write ${rel}: ${messageOf(error)}`, error),
    });
  });

const downloadFiles = (
  staging: string,
  source: string,
  revision: string,
  prefix: string,
  files: readonly string[],
  http: RegistryHttp,
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    for (const rel of files) {
      const repoPath = prefix === "" ? rel : `${prefix}/${rel}`;
      const bytes = yield* fetchRawFile(source, revision, repoPath, http);
      yield* writeStaged(staging, rel, bytes);
    }
  });

const downloadInto = (staging: string, source: string, revision: string, skillId: string, http: RegistryHttp): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const blobs = yield* fetchRepoBlobs(source, revision, http).pipe(Effect.orElseSucceed(() => null));
    if (blobs !== null) {
      const located = locateSkillFiles(source, blobs, skillId);
      if (located !== null) {
        return yield* downloadFiles(staging, source, revision, located[0], located[1], http);
      }
    }
    // Fallback when GitHub API is rate-limited or doesn't match: probe standard SKILL.md locations via raw.githubusercontent.com.
    const probes = [`skills/${skillId}/SKILL.md`, `.agents/skills/${skillId}/SKILL.md`, `${skillId}/SKILL.md`, "SKILL.md"];
    for (const repoPath of probes) {
      const bytes = yield* fetchRawFile(source, revision, repoPath, http).pipe(Effect.orElseSucceed(() => null));
      if (bytes !== null) {
        yield* writeStaged(staging, "SKILL.md", bytes);
        return;
      }
    }
    return yield* failure(`Could not find SKILL.md for “${skillId}” in ${source}.`);
  });

/**
 * Download `entry` from GitHub into `storeRoot/<name>/` via a staging directory so failed downloads never leave a
 * broken skill behind. Every request pins the commit `HEAD` resolves to: the raw file host caches moving refs for
 * minutes, so downloading by `HEAD` can install the previous revision right after a push. Falls back to probing
 * standard raw GitHub paths if the GitHub tree API is rate-limited.
 */
export const installFromGithub = (
  storeRoot: string,
  entry: CatalogEntry,
  http: RegistryHttp = defaultRegistryHttp,
): Effect.Effect<InstalledSkill, Failure> =>
  Effect.gen(function* () {
    if (!validSource(entry.source)) return yield* failure(`Invalid skill source “${entry.source}”.`);
    const targetName = folderName(entry);
    if (targetName === null) return yield* failure(`Invalid skill name “${entry.name}”.`);
    const revision = yield* resolveHead(entry.source, http);
    yield* Effect.tryPromise({
      try: () => mkdir(storeRoot, { recursive: true }),
      catch: (error) => failure(`Couldn't create skills folder: ${messageOf(error)}`, error),
    });
    return yield* withStaging(storeRoot, (stagingDir) =>
      Effect.gen(function* () {
        yield* downloadInto(stagingDir, entry.source, revision, entry.skillId, http);
        const skillMd = yield* Effect.tryPromise({
          try: () => readFile(join(stagingDir, "SKILL.md"), "utf8"),
          catch: (error) => failure(`Downloaded skill is missing a readable SKILL.md: ${messageOf(error)}`, error),
        });
        return yield* placeStaged(stagingDir, storeRoot, targetName, entry, skillMd).pipe(
          Effect.mapError((error) => failure(`Couldn't place skill into ${error.message}`, error)),
        );
      }),
    );
  });

/** Install every `SKILL.md` package inside a GitHub `owner/repo` using a single Git Trees lookup. */
export const installRepoFromGithub = (
  storeRoot: string,
  source: string,
  installed: readonly InstalledSkill[],
  http: RegistryHttp = defaultRegistryHttp,
): Effect.Effect<InstalledSkill[], Failure> =>
  Effect.gen(function* () {
    if (!validSource(source)) return yield* failure(`Invalid GitHub repository “${source}”.`);
    const revision = yield* resolveHead(source, http);
    const blobs = yield* fetchRepoBlobs(source, revision, http);
    const discovered = entriesFromTree(source, blobs);
    if (discovered.length === 0) return yield* failure(`No SKILL.md packages found in ${source}.`);

    const entries = discovered.filter((entry) => catalogStatus(installed, entry).kind !== "installed");
    const folders = new Set<string>();
    for (const entry of entries) {
      const folder = folderName(entry);
      if (folder === null) continue;
      const status = catalogStatus(installed, entry);
      if (status.kind === "nameInUse") {
        return yield* failure(`${folder} is already installed from ${status.owner}.`);
      }
      const key = folder.toLowerCase();
      if (folders.has(key)) {
        return yield* failure(`Several packages in ${source} would install to ${folder}.`);
      }
      folders.add(key);
    }
    if (entries.length === 0) {
      return yield* failure(`All skills from ${source} are already installed. Use Update repo to refresh them.`);
    }

    yield* Effect.tryPromise({
      try: () => mkdir(storeRoot, { recursive: true }),
      catch: (error) => failure(`Couldn't create skills folder: ${messageOf(error)}`, error),
    });

    const placed: InstalledSkill[] = [];
    let lastErr: Failure | null = null;
    for (const entry of entries) {
      const targetName = folderName(entry);
      if (targetName === null) continue;
      const located = locateSkillFiles(source, blobs, entry.skillId);
      if (located === null) continue;
      const result = yield* withStaging(storeRoot, (stagingDir) =>
        Effect.gen(function* () {
          yield* downloadFiles(stagingDir, source, revision, located[0], located[1], http);
          const skillMd = yield* Effect.promise(() => readFile(join(stagingDir, "SKILL.md"), "utf8").catch(() => null));
          if (skillMd === null) return null;
          return yield* placeStaged(stagingDir, storeRoot, targetName, entry, skillMd).pipe(
            Effect.mapError((error) => failure(`Couldn't place ${error.message}`, error)),
          );
        }),
      ).pipe(Effect.result);

      if (result._tag === "Success") {
        if (result.success !== null) placed.push(result.success);
      } else {
        lastErr = result.failure;
      }
    }

    if (placed.length === 0) {
      return yield* lastErr ?? failure(`Couldn't install any skills from ${source}.`);
    }
    return placed;
  });

export function percentEncode(input: string): string {
  const bytes = Buffer.from(input, "utf8");
  let out = "";
  for (const byte of bytes) {
    const safe =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e;
    out += safe ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
