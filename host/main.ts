/**
 * The host process: `m4code --host`, and the child the desktop app starts, as plain Node or as Electron with
 * `ELECTRON_RUN_AS_NODE=1`.
 *
 * What a parent process gets with `--parent`:
 * - stdin is a pipe it keeps open. When it closes, also because the parent died, the host ends every agent and terminal
 *   and exits 0, within 10 seconds. `{"m4code":"prepareUpdate"}` on a line asks whether an update may go ahead.
 * - stdout has one JSON object per line with an `m4code` key; other lines are to be ignored. `ready` (with `url`, `http`
 *   and `pid`; the token is in `host.json`, written before it), `attach` (another host has the folder), `error`,
 *   `notify` (a notice for the desktop) and `update` (the answer to `prepareUpdate`, with `error` null when it may).
 */

import { enableCompileCache, flushCompileCache } from "node:module";
import { join } from "node:path";

/** How long the host has to end everything before the process goes anyway. */
const END_WITHIN_MS = 10_000;

const argv = process.argv.slice(2);

// V8's compile cache saves compiling the bundles on every start. It lives beside the host's data so it follows --data
// and stays writable when the bundles themselves are inside app.asar; Node versions its subfolder, so updates start fresh.
const dataAt = argv.indexOf("--data");
const dataFolder = dataAt < 0 ? undefined : argv[dataAt + 1];
const cacheData = dataFolder ?? process.env["M4CODE_DATA_DIR"];
const cacheFolder = process.env["M4CODE_COMPILE_CACHE"] ?? (cacheData === undefined ? undefined : join(cacheData, "compile-cache"));
if (cacheFolder !== undefined && cacheFolder !== "") {
  try {
    enableCompileCache(cacheFolder);
  } catch {
    // The cache is only a speedup; a folder that cannot be written must not keep the host from starting.
  }
}

if (argv.includes("--selfcheck")) {
  const { selfcheck } = await import("./selfcheck.ts");
  const report = await selfcheck();
  console.log(JSON.stringify(report));
  process.exit(report["terminal"] === "ok" ? 0 : 1);
} else if (argv[0] === "--acp") {
  // An agent's hook runs this for every tool call, so nothing else is loaded for it.
  if (argv[1] === "--read-only-hook") {
    const { runHook } = await import("./harness/antigravity/read-only.ts");
    await runHook();
  } else {
    process.stderr.write("m4code: --acp takes --read-only-hook.\n");
    process.exitCode = 1;
  }
} else if (argv[0] === "--mcp-title") {
  const { runMcp } = await import("./mcp/server.ts");
  process.exit(await runMcp());
} else if (argv[0] === "--version") {
  const { VERSION } = await import("./base/version.ts");
  process.stdout.write(`m4code ${VERSION}\n`);
} else if (argv[0] === "--host") {
  await runHost();
} else {
  process.stderr.write("m4code: this is the host. Start it with --host.\n");
  process.exitCode = 2;
}

async function runHost(): Promise<never> {
  const [{ createInterface }, http, { Effect }, logging, { readOptions }, { prepareChildEnv }, { start: startProcess }] = await Promise.all([
    import("node:readline"),
    import("node:http"),
    import("./effect.ts"),
    import("./logging.ts"),
    import("./core/options.ts"),
    import("./platform/shell.ts"),
    import("./platform/command.ts"),
  ]);
  const parent = argv.includes("--parent");
  // A parent that died takes its end of the pipes with it; writing there must not end the host before it has cleaned up.
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  const tell = (message: Readonly<Record<string, unknown>>): void => {
    if (parent) process.stdout.write(`${JSON.stringify(message)}\n`);
  };
  const exit = (code: number): Promise<never> =>
    // What was written goes out first, and a parent that reads nothing cannot keep the process.
    new Promise(() => {
      setTimeout(() => process.exit(code), 1_000);
      process.stdout.write("", () => process.exit(code));
    });
  const refuse = (words: string, code: number): Promise<never> => {
    tell({ m4code: "error", message: words });
    process.stderr.write(`m4code: ${words}\n`);
    return exit(code);
  };

  const options = readOptions(argv);
  if ("message" in options) return refuse(options.message, 2);
  // Everything that finds the data folder by itself finds this one, not the real app's.
  process.env["M4CODE_DATA_DIR"] = options.data;
  logging.init(options.data, "host");
  // What would go to the console goes to the log: stdout is the parent's.
  for (const [method, level] of [["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"], ["debug", "DEBUG"]] as const) {
    console[method] = (...words: unknown[]) => logging.log(level, words.map(String).join(" "));
  }
  // As a task that panics leaves the others running: one broken callback must not orphan every agent.
  process.on("uncaughtException", (error) => logging.log("ERROR", "something broke", { error: String(error.stack ?? error) }));
  process.on("unhandledRejection", (reason) => logging.log("ERROR", "a promise was not handled", { error: String(reason) }));
  prepareChildEnv();
  delete process.env["ELECTRON_RUN_AS_NODE"];
  process.env["NODE_USE_ENV_PROXY"] = "1";
  (http as unknown as { setGlobalProxyFromEnv?: () => void }).setGlobalProxyFromEnv?.();

  let requestEnd!: () => void;
  const ending = new Promise<void>((resolve) => {
    requestEnd = () => {
      // Also bounds a start that is still under way.
      setTimeout(() => {
        logging.log("WARN", "the host did not end in time");
        // Going alone would leave what agents and terminals started. Windows can end the host with all of it.
        if (process.platform !== "win32") return process.exit(1);
        // Detached: the job-killing tree helper must outlive the host it is ending, and finish its walk.
        let killer;
        try {
          killer = startProcess("taskkill", ["/T", "/F", "/PID", String(process.pid)], { detached: true, stdio: "ignore" });
        } catch {
          process.exit(1);
          return;
        }
        killer.once("error", () => process.exit(1));
        killer.once("close", () => process.exit(1));
      }, END_WITHIN_MS).unref();
      resolve();
    };
  });
  let ended = false;
  const end = (): void => {
    if (!ended) requestEnd();
    ended = true;
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, end);

  let prepare: (() => Promise<string | null>) | null = null;
  if (parent) {
    const lines = createInterface({ input: process.stdin });
    lines.on("line", (line) => {
      let asked: unknown;
      try {
        asked = (JSON.parse(line) as { m4code?: unknown } | null)?.m4code;
      } catch {
        return;
      }
      if (asked !== "prepareUpdate") return;
      void (prepare?.() ?? Promise.resolve("m4code is still starting.")).then((error) => tell({ m4code: "update", error }));
    });
    lines.on("close", end);
    process.stdin.on("error", end);
  }

  const { start } = await import("./start.ts");
  const logged = <A, E>(effect: import("effect").Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, logging.layer));
  const outcome = await logged(
    Effect.match(start({ options, parent, endRequested: () => void setTimeout(end, 100) }), {
      onFailure: (error) => ({ kind: "failed", message: error.message }) as const,
      onSuccess: (result) => result,
    }),
  );
  if (outcome.kind === "failed") {
    logging.log("ERROR", "the host did not start", { why: outcome.message });
    return refuse(outcome.message, 1);
  }
  if (outcome.kind === "attach") {
    tell({ m4code: "attach", url: outcome.url });
    process.stderr.write(`m4code: another m4code already serves this data folder at ${outcome.url}.\n`);
    return exit(1);
  }

  const { host, address, stop } = outcome;
  const { showAddress } = await import("./core/options.ts");
  const base = `http://${showAddress(address)}`;
  host.events.subscribe(({ event }) => {
    if (event.type !== "notify") return;
    const { threadId, title, body, kind } = event;
    tell({ m4code: "notify", threadId, title, body, kind });
  });
  prepare = () => logged(Effect.match(host.sessions.prepareUpdate, { onFailure: (error) => error.message, onSuccess: () => null }));
  if (parent) tell({ m4code: "ready", url: `ws://${showAddress(address)}/ws`, http: base, pid: process.pid });
  else {
    process.stdout.write(`m4code host listening on ${base}\n`);
    const remote = host.network.address();
    if (remote !== null) process.stdout.write(`Pair from another desktop or the hosted web app using ${remote}.\n`);
  }
  // Write what was compiled after the ready line, so the next start reuses it even if this host is killed abruptly.
  const flush = setTimeout(() => {
    try {
      flushCompileCache();
    } catch {
      // The cache is only a speedup.
    }
  }, 0);
  flush.unref();

  await ending;
  await logged(stop).catch((error: unknown) => logging.log("ERROR", "the host did not end cleanly", { error: String(error) }));
  return exit(0);
}
