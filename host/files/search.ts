/**
 * `files.search` and `files.symbols`. Plain data in and out and no shared state, so either can run in a worker thread.
 */
import { readFile, stat } from "node:fs/promises";

import { Effect } from "effect";

import type { CodeSymbol } from "@/protocol/CodeSymbol";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { filesOf, list, rankPaths } from "../files.ts";
import { byBytes } from "../git/order.ts";
import { definition, relativeTo, SYMBOL_FILE_LIMIT } from "./definition.ts";
import { lines, pacer, trim } from "./text.ts";

/** How many entries one walk collects, as the editor's quick open did. */
export const WALK_LIMIT = 20_000;

export interface SearchInput {
  readonly root: string;
  readonly query: string;
  /** 50 files or 30 symbols when left out. */
  readonly limit?: number | null;
}

/** The project's files that match `query`, best first, as paths relative to `root`. */
export async function rankProject(input: SearchInput, signal?: AbortSignal): Promise<string[]> {
  const listing = await list(input.root, WALK_LIMIT, signal);
  const paths = filesOf(listing.nodes).map((path) => relativeTo(path, listing.root));
  return rankPaths(input.query, paths, input.limit ?? 50).map((i) => paths[i] as string);
}

/** Every definition in the project whose name holds `query`, ignoring case: exact names first, then prefixes, then the
 * rest, shorter names before longer. */
export async function findSymbols(input: SearchInput, signal?: AbortSignal): Promise<CodeSymbol[]> {
  const needle = trim(input.query).toLowerCase();
  const limit = input.limit ?? 30;
  if (needle === "" || limit === 0) return [];
  const listing = await list(input.root, WALK_LIMIT, signal);
  const paths = filesOf(listing.nodes);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const found: { rank: number; length: number; symbol: CodeSymbol }[] = [];
  const pause = pacer();
  const source = async (path: string) => {
    try {
      return (await stat(path)).size > SYMBOL_FILE_LIMIT ? null : decoder.decode(await readFile(path));
    } catch {
      return null;
    }
  };
  for (let from = 0; from < paths.length; from += 32) {
    signal?.throwIfAborted();
    const batch = paths.slice(from, from + 32);
    const texts = await Promise.all(batch.map(source));
    for (let i = 0; i < batch.length; i++) {
      const text = texts[i];
      // A name that holds the query is in a file that holds it.
      if (text === null || text === undefined || !text.toLowerCase().includes(needle)) continue;
      const path = relativeTo(batch[i] as string, listing.root);
      for (const [at, line] of lines(text).entries()) {
        const defined = definition(line);
        if (!defined) continue;
        const lower = defined.name.toLowerCase();
        if (!lower.includes(needle)) continue;
        const rank = lower === needle ? 0 : lower.startsWith(needle) ? 1 : 2;
        const symbol = { name: defined.name, kind: defined.kind, path, line: at + 1 };
        found.push({ rank, length: Buffer.byteLength(defined.name), symbol });
      }
      await pause();
    }
  }
  found.sort(
    (a, b) => a.rank - b.rank || a.length - b.length || byBytes(a.symbol.path, b.symbol.path) || a.symbol.line - b.symbol.line,
  );
  return found.slice(0, limit).map(({ symbol }) => symbol);
}

/** A scan as an `Effect`: interrupting it stops it at its next file or folder. */
export const scanning = <A>(work: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, Failure> =>
  Effect.tryPromise({ try: work, catch: (error) => failure(`The filesystem task stopped: ${messageOf(error)}`, error) });

export const searchFiles = (input: SearchInput) => scanning((signal) => rankProject(input, signal));

export const searchSymbols = (input: SearchInput) => scanning((signal) => findSymbols(input, signal));
