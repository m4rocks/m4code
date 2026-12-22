import type { ThemeMode } from "@/hooks/useThemeMode";

import HighlightWorker from "./highlight.worker?worker";

/**
 * Highlighting for one code block at a time, done by a worker so that opening a session full of code never holds up a
 * tap or a scroll. The worker starts the first time a message actually contains a fence, so a session with no code
 * never pays for it.
 */

/** Fence names that mean a language we know under another name. */
const ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  yml: "yaml",
  md: "markdown",
  "c#": "csharp",
  "c++": "cpp",
  dockerfile: "docker",
};

const MAX_CACHED_BLOCKS = 400;
const cache = new Map<string, string>();

export interface HighlightRequest {
  code: string;
  /** Already through `normalizeLanguage`. */
  language: string;
  theme: ThemeMode;
}

export type HighlightAnswer = { html: string } | { error: string };

interface Job extends HighlightRequest {
  resolve: (html: string) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
let running: Job | null = null;
let waiting: Job[] = [];

/** One block at a time, so a reply still streaming its code drops the versions it has outgrown instead of queueing them. */
function runNext(): void {
  if (running !== null) return;
  const job = waiting.shift();
  if (job === undefined) return;
  running = job;
  try {
    worker ??= startWorker();
    worker.postMessage({ code: job.code, language: job.language, theme: job.theme } satisfies HighlightRequest);
  } catch (error) {
    settle({ error: String(error) });
  }
}

function settle(answer: HighlightAnswer): void {
  const job = running;
  running = null;
  if (job !== null) {
    if ("html" in answer) {
      remember(cacheKey(job.code, job.language, job.theme), answer.html);
      job.resolve(answer.html);
    } else job.reject(new Error(answer.error));
  }
  runNext();
}

function startWorker(): Worker {
  const started = new HighlightWorker();
  started.onmessage = (event: MessageEvent<HighlightAnswer>) => settle(event.data);
  // It could not start, or broke: the block stays plain, and the next one gets a new worker.
  started.onerror = () => {
    started.terminate();
    worker = null;
    settle({ error: "The highlighter stopped." });
  };
  return started;
}

function normalizeLanguage(language: string): string {
  const lowered = language.trim().toLowerCase();
  return ALIASES[lowered] ?? lowered;
}

function cacheKey(code: string, language: string, theme: ThemeMode): string {
  return `${theme}\u0000${normalizeLanguage(language)}\u0000${code}`;
}

/** Synchronous cache read so remounted virtualized code blocks render highlighted on their first paint. */
export function getCachedHighlight(code: string, language: string, theme: ThemeMode): string | null {
  return cache.get(cacheKey(code, language, theme)) ?? null;
}

function remember(key: string, html: string): void {
  if (cache.size >= MAX_CACHED_BLOCKS) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, html);
}

/** The block as highlighted HTML. Aborting drops it if its turn has not come; one already running still answers. */
export function highlightCode(code: string, language: string, theme: ThemeMode, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const job: Job = { code, language: normalizeLanguage(language), theme, resolve, reject };
    signal.addEventListener("abort", () => {
      waiting = waiting.filter((other) => other !== job);
    });
    waiting.push(job);
    runNext();
  });
}
