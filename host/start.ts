/**
 * What `--host` does: take the data folder, put the whole host together, serve it and start its background jobs; and the
 * one way it ends again, which leaves no agent or terminal behind.
 */
import { mkdirSync } from "node:fs";
import * as http from "node:http";
import { flushCompileCache } from "node:module";
import { createInterface } from "node:readline";

import { Duration, Effect, Exit, FiberSet, Scope, Semaphore } from "effect";

import type { MachineKind } from "@/protocol/MachineKind";

import { type Failure, failure, messageOf, refuse } from "./base/errors.ts";
import { compose, type Extensions, type Outside } from "./compose.ts";
import { SubagentTools } from "./agents/subagents.ts";
import { createArchitecture } from "./architecture/architecture.ts";
import { createBridge } from "./bridge/bridge.ts";
import { type Address, isLoopback, type Options, readOptions, showAddress } from "./core/options.ts";
import { DEV, lock } from "./datadir.ts";
import * as logging from "./logging.ts";
import { start as startProcess } from "./platform/command.ts";
import { prepareChildEnv } from "./platform/shell.ts";
import { advertPath, readAdvert, writeAdvert } from "./core/advert.ts";
import { set as setAutostart } from "./autostart.ts";
import { startWatching } from "./files/watch.ts";
import { guardedImage } from "./files/access.ts";
import { isReservedFolder } from "./core/folders.ts";
import { StayAwake } from "./core/stay-awake.ts";
import { detect, mainCheckout } from "./git/info.ts";
import { take } from "./git/snapshot.ts";
import { createAttachedGithub } from "./github/attached.ts";
import { forwardHex } from "./hex/forward.ts";
import { ADAPTERS, overrideServer } from "./harness/registry.ts";
import { createMaintenance } from "./harness/maintenance.ts";
import { HarnessUpdater } from "./harness/updates.ts";
import { beginForcedShutdown, launch } from "./harness/acp/connection.ts";
import { alone, probe } from "./harness/probe.ts";
import { agentEnv } from "./harness/subagents.ts";
import { complete } from "./harness/text-generation.ts";
import type { Host } from "./host.ts";
import { jobs, resumeAtReset } from "./jobs.ts";
import type { LanguageServers } from "./lsp/lsp.ts";
import type { LspPool } from "./lsp/pool.ts";
import { createMcp, SESSION_OFF_META } from "./mcp/launch.ts";
import { writeConfig } from "./mcp/config.ts";
import { SHORT_WAIT, toolsOff } from "./mcp/features.ts";
import { createMeshLive } from "./peers/live.ts";
import { createPeers, normalizePeerOrigin, transport } from "./peers/peers.ts";
import { createMeshProxy, NonceGuard } from "./peers/proxy.ts";
import { createReplication } from "./peers/replication.ts";
import { isSharedSetting } from "./peers/sync.ts";
import { homeDir, pathKey } from "./platform/paths.ts";
import { hostName, machineKind } from "./platform/machine.ts";
import { wakeLock } from "./platform/wake-lock.ts";
import { fileMethods } from "./rpc/file-methods.ts";
import { gitMethods } from "./rpc/git-methods.ts";
import { githubMethods } from "./rpc/github-methods.ts";
import { harnessMethods } from "./rpc/harness-methods.ts";
import { type Area, makeDispatch } from "./rpc/dispatch.ts";
import { descriptorOf, deviceMethods, hostMethods, peerMethods, projectMethods, settingMethods } from "./rpc/host-methods.ts";
import { platformMethods } from "./rpc/platform-methods.ts";
import { createLocalExecutor, updateMethods, type LocalExecutor } from "./rpc/update-methods.ts";
import { talkMethods, threadMethods } from "./rpc/session-methods.ts";
import { createSkillMethods } from "./rpc/skill-methods.ts";
import { worktreeMethods } from "./rpc/worktree-methods.ts";
import type { Dispatch } from "./server/client.ts";
import { serve, type ServerNeeds } from "./server/http.ts";
import { serveHttps, TAILNET_PORT, tailnetPlan, tailscaleInfo } from "./server/tailscale.ts";
import { consumeResumeOnStartup, queueStopped } from "./session/queue-state.ts";
import { devicesEpoch } from "./store/devices.ts";
import { executablePath } from "./store/settings.ts";
import { createTerminals, type Terminals } from "./terminals/terminals.ts";
import { createWorktrees } from "./threads/worktrees.ts";
import { newMessage } from "./threads/create.ts";
import { projectBlock } from "./threads/project-only.ts";
import { serverRoot, serverUpdater } from "./update/server.ts";

/** How long a new host waits for the folder: an update or restart starts it while the old one is still closing. */
const LOCK_PATIENCE_MS = 500;
/** How long the sessions get to save their turns as the host ends. */
const STOP_SESSIONS_MS = 5_000;
/** How often a loopback host looks for Tailscale again until it is on the tailnet. */
const TAILNET_RETRY = "15 seconds";
/** How often idle language servers are ended. */
const LSP_REAP = "1 minute";
/** What a session that was working when the host stopped is sent at the next start. */
export const STARTUP_CONTINUE = "Continue where you left off. m4code restarted while you were working.";

/** Carry on the sessions a previous host stopped mid-turn. The marks are consumed every start, so turning auto-resume
 * on later never brings back sessions stopped before the setting was on. */
export function resumeOnStartup(host: Host): void {
  const autoResume = host.settings.current.auto_resume_on_startup;
  const started = consumeResumeOnStartup(host.db, (thread) => {
    if (!autoResume) return null;
    if (thread.closedAt !== null || thread.status === "failed" || thread.status === "limited") return null;
    if (queueStopped(host.db, thread.id) || host.sessions.running(thread.id) !== null) return null;
    // Enqueued and promoted in the same transaction that clears the mark, so an enqueue failure never loses both.
    return newMessage(STARTUP_CONTINUE, { origin: { kind: "startupResume" } });
  });
  for (const id of started) host.sessions.start(id);
}

export interface StartNeeds {
  readonly options: Options;
  /** A window started this host and ends it: the installer's `/desktop-update` is not offered. */
  readonly parent: boolean;
  /** The host was asked over HTTP to end, for an update. */
  readonly endRequested: () => void;
}

export interface Started {
  readonly kind: "started";
  readonly host: Host;
  /** Where it listens. */
  readonly address: Address;
  /** Ends every session, terminal and server, and lets the folder go. */
  readonly stop: Effect.Effect<void>;
}

/** Another process owns the data folder. */
export interface Attach {
  readonly kind: "attach";
  readonly url: string;
}

const closing = (scope: Scope.Closeable): Effect.Effect<void> => Scope.close(scope, Exit.void);

export const start = (needs: StartNeeds): Effect.Effect<Started | Attach, Failure> =>
  Effect.gen(function* () {
    const { data, bind, allowAnyBind } = needs.options;
    const headless = !needs.parent;
    yield* Effect.try({
      try: () => mkdirSync(data, { recursive: true }),
      catch: (error) => failure(`Could not create ${data}: ${messageOf(error)}`, error),
    });
    // Closed last to first: the server and what it serves, then what runs in the background, then the store and the lock.
    const stored = yield* Scope.make();
    const background = yield* Scope.make();
    const services = yield* Scope.make();
    const close = Effect.andThen(closing(services), Effect.andThen(closing(background), closing(stored)));

    const whole = Effect.gen(function* () {
      const held = yield* Scope.provide(
        Effect.acquireRelease(lock(data, LOCK_PATIENCE_MS), (taken) => Effect.sync(() => taken?.release())).pipe(
          // Without the lock a second host would race this one on the store: refuse to start.
          Effect.mapError((error) => failure(`Could not take ${data} for this m4code: ${error.message}`, error)),
        ),
        stored,
      );
      if (held === null) {
        const advert = readAdvert(data);
        yield* close;
        if (advert === null) return yield* failure(`Another m4code is using ${data} and did not say where it listens.`);
        return { kind: "attach", url: advert.url } satisfies Attach;
      }

      const fibers = yield* Scope.provide(FiberSet.make<unknown, never>(), background);
      const run = yield* FiberSet.runtime(fibers)<never>();
      const fork = (effect: Effect.Effect<unknown>): void =>
        void run(Effect.catchDefect(effect, (defect) => Effect.logError("a background job broke", defect)));
      // Work that is not needed to answer the first hello starts once the host has returned and said it is listening.
      const forkAfterReturn = (effect: Effect.Effect<unknown>): void => fork(Effect.andThen(Effect.sleep(0), effect));

      // What a dev or test host's agent stands in for: no real CLI is asked about anything.
      const fakeAgent = (process.env["M4CODE_ACP_SERVER"] ?? "") !== "";
      const named = process.env["M4CODE_HOST_NAME"];
      // A dev build says so in its name, so the devices list and linked desktops tell it from the installed app.
      const name = named !== undefined && named.trim() !== "" ? named : `${yield* hostName}${DEV ? " (dev)" : ""}`;
      // Served at once from the last detection, or desktop on the first start, which detects and stores it below.
      let machine: MachineKind = "desktop";

      let listening: Address | null = null;
      let remote: Address | null = null;
      let publicUrl: string | null = null;
      let httpsError: string | null = null;
      const network = {
        address: () => publicUrl ?? (remote ?? listening ? `http://${showAddress((remote ?? listening)!)}` : null),
        port: () => listening?.port ?? null,
      };

      let awake: Scope.Closeable | null = null;
      const acquireWake = (scope: Scope.Closeable): void => {
        if (awake === scope) fork(Scope.provide(wakeLock, scope));
      };
      const stayAwake = new StayAwake({
        allowed: () => made?.settings.current.wake_lock ?? false,
        hold: (on) => {
          if (on) {
            const scope = Effect.runSync(Scope.fork(services));
            awake = scope;
            // After what is running now, so neither the start nor a turn waits for a program to be started.
            forkAfterReturn(Effect.sync(() => acquireWake(scope)));
          } else if (awake !== null) {
            fork(closing(awake));
            awake = null;
          }
        },
      });

      // Made after the host, which they need; the host asks for them only once it runs.
      let terminals: Terminals | null = null;
      let skillSync: Host["syncSkills"] = () => undefined;
      let made: Host | null = null;

      const outside: Outside = {
        data,
        hostName: name,
        machine: () => (headless ? "server" : machine),
        fork,
        adapters: ADAPTERS,
        maintenance: createMaintenance({
          fakeAgent,
          onAuthChanged: (harness) => made?.harnesses.refreshModelsOnAuthChange(harness) ?? Effect.void,
        }),
        probe: probe({ cwd: data, configured: (adapter) => executablePath(made!.settings.current, adapter.harness) }),
        alone,
        complete: (model, system, prompt, patienceMs) =>
          complete(model, system, prompt, {
            timeout: Duration.millis(patienceMs),
            data,
            claudePath: executablePath(made!.settings.current, "claude"),
          }),
        fakeAgent,
        wakeLock: () => stayAwake.refresh(),
        network,
        terminalsOpen: () => terminals?.hasSessions() ?? false,
        unresumableTerminalsOpen: () => terminals?.hasUnresumable() ?? false,
      };

      // The one the skill calls and the linked desktops both change the managed skills under.
      const skillLock = yield* Semaphore.make(1);
      let links: ReturnType<typeof createPeers> | null = null;
      let replicas: ReturnType<typeof createReplication> | null = null;
      let updater: HarnessUpdater | null = null;
      let executor: LocalExecutor | null = null;
      let maintenance: ReturnType<typeof createMaintenance> | null = null;
      let skills: ReturnType<typeof createSkillMethods> | null = null;
      let attached: ReturnType<typeof createAttachedGithub> | null = null;
      let worktrees: ReturnType<typeof createWorktrees> | null = null;
      let architecture: ReturnType<typeof createArchitecture> | null = null;
      let bridge: ReturnType<typeof createBridge> | null = null;
      let children: SubagentTools | null = null;
      // Language-server code is loaded on first use; the blocks below fill these in when built.
      let pool: LspPool | null = null;
      let languageServers: LanguageServers | null = null;

      const composed = yield* Scope.provide(
        compose(outside, ({ host, observations, usage }): Extensions => {
          made = host;
          const trees = createWorktrees(host);
          const copies = createReplication(host, { transport });
          // One maintenance shared by the harness pages, the harness updater and the harnesses' sign-in readings, so
          // their claims on a CLI exclude each other and their cache is one.
          const shared = outside.maintenance;
          maintenance = shared;
          const harnessUpdater = new HarnessUpdater({
            maintenance: shared,
            adapters: () => ADAPTERS,
            configured: (harness) => executablePath(host.settings.current, harness),
            busyCount: (harness) => host.db.busyThreadCount(harness),
            onChange: (entry) => host.updates.setHarness(entry),
            onRemoved: (harness) => host.updates.removeHarness(harness),
            getState: (harness) => host.updates.harnessState(harness),
            refreshHarnesses: () => {
              host.harnesses.refresh();
              host.harnesses.refreshModels();
            },
            fork,
          });
          updater = harnessUpdater;
          // One dispatch for local calls and relayed /peer-update calls, holding an app install until harnesses settle.
          const execute = createLocalExecutor(host, harnessUpdater);
          executor = execute;
          const peers = createPeers(host, {
            transport,
            observations,
            lock: skillLock,
            targets: ADAPTERS,
            home: homeDir,
            syncSkills: (extra) => skillSync(extra),
            pullReplicas: copies.schedulePull,
            // A relayed /peer-update dispatches exactly as a local update.* call does.
            runUpdate: (action, options) => execute(action, options),
          });
          const methods = createSkillMethods(host, {
            home: homeDir,
            targets: ADAPTERS,
            lock: skillLock,
            recordUpsert: peers.recordUpsert,
            recordRemove: peers.recordRemove,
          });
          const github = createAttachedGithub(host, {
            fakeAgent,
            sendCleanup: (id, prompt) => host.sessions.deliver(id, newMessage(prompt, { origin: { kind: "githubCleanup" } }), false),
          });
          const subagents = new SubagentTools(host);
          children = subagents;
          const maps = createArchitecture(host);
          const tools = createBridge(host, {
            subagents,
            worktrees: trees,
            architecture: maps,
            lsp: { tool: (...asked) => Effect.flatMap(poolReady!, (ready) => ready.tool(...asked)) },
            usage,
            transport,
            peers: peers.list,
          });
          skillSync = methods.syncSkills;
          [links, replicas, skills, attached, worktrees, architecture, bridge] = [peers, copies, methods, github, trees, maps, tools];
          return {
            worktrees: trees,
            subagents,
            peers,
            github,
            launch: {
              connect: launch,
              overrideServer,
              environment: agentEnv,
              block: (folder, files) => projectBlock(host, folder, files),
              syncSkills: (harness) => skillSync(harness),
              ...createMcp(host, { subagents, architecture: maps }),
            },
            workspace: {
              checkpoint: (folder, threadId) => take(folder, threadId).pipe(Effect.orElseSucceed(() => null)),
              mainCheckout: (folder) => Effect.map(detect(folder), (git) => (git === null ? null : mainCheckout(git))),
              isSameFolder: (a, b) => pathKey(a) === pathKey(b),
              cancelChecks: tools.cancelChecks,
            },
            syncSkills: (extra) => skillSync(extra),
            pushMcpConfig: () => {
              const settings = host.settings.current;
              for (const threadId of host.sessions.ids) {
                try {
                  const thread = host.db.thread(threadId);
                  if (thread === null) continue;
                  const targets = subagents.targets(thread.harness);
                  const { mcpOff, toolTimeoutMs } = host.adapter(thread.harness);
                  const settingsOff = toolsOff(settings.m4code_tools_off, toolTimeoutMs === undefined ? mcpOff : [...mcpOff, SHORT_WAIT]);
                  // Session-specific flags stored at launch; a settings push must never re-enable them.
                  const stored = host.db.threadMeta(threadId)[SESSION_OFF_META];
                  const sessionOff = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === "string") : [];
                  const off = [...new Set([...settingsOff, ...sessionOff])];
                  writeConfig(host.data, threadId, { targets, off });
                } catch (error) {
                  logging.log("WARN", "pushing MCP config failed", { threadId, error: messageOf(error) });
                }
              }
            },
          };
        }),
        stored,
      );
      const { host, usage, advice } = composed;
      yield* Scope.provide(
        Effect.acquireRelease(
          Effect.sync(() => host.events.subscribe(({ event }) => stayAwake.hear(event))),
          (unsubscribe) =>
            Effect.sync(() => {
              unsubscribe();
              stayAwake.close();
            }),
        ),
        services,
      );
      // A packaged Linux server under systemd updates itself; a desktop host waits for its shell to report.
      const root = serverRoot();
      if (root !== null) {
        host.updates.attachHostUpdater(
          serverUpdater({
            root,
            prepareUpdate: host.sessions.prepareUpdate,
            endRequested: needs.endRequested,
            report: (fields, replyTo, replyError) => host.updates.ownReport(fields, replyTo, replyError),
          }),
        );
      }
      const peers = links!;
      const harnessUpdater = updater!;
      const execute = executor!;
      const sharedMaintenance = maintenance!;
      const copies = replicas!;
      const github = attached!;
      const maps = architecture!;
      const tools = bridge!;
      // Machine detection asks PowerShell on Windows: every start serves the stored kind (or desktop) at once and
      // corrects it in the background.
      const storedMachine = host.db.setting("host", "machine");
      if (storedMachine === "laptop" || storedMachine === "desktop") machine = storedMachine;
      const rememberMachine = (kind: MachineKind): Effect.Effect<void> =>
        Effect.sync(() => {
          if (host.db.setting("host", "machine") === kind) return;
          const changed = kind !== machine;
          machine = kind;
          host.db.setSetting("host", "machine", kind);
          if (changed) peers.schedulePush();
        });
      const poolReady = yield* Effect.cached(
        Scope.provide(
          Effect.gen(function* () {
            const { createLspPool } = yield* Effect.promise(() => import("./lsp/pool.ts"));
            const made = yield* createLspPool({
              access: host.folders,
              dataDir: data,
              projects: () => host.db.projects(),
              thread: (id) => host.db.thread(id),
            });
            pool = made;
            return made;
          }),
          services,
        ),
      );
      const languageReady = yield* Effect.cached(
        Scope.provide(
          Effect.gen(function* () {
            const { createLanguageServers } = yield* Effect.promise(() => import("./lsp/lsp.ts"));
            const made = yield* createLanguageServers({
              access: host.folders,
              dataDir: data,
              publisher: { publishTo: (event, connection) => host.events.publishTo(event, connection) },
            });
            languageServers = made;
            return made;
          }),
          services,
        ),
      );
      // Sessions say how they ended while there is still a store to say it in.
      const stopSessions = host.sessions.stopAll(STOP_SESSIONS_MS);

      const opened = yield* Scope.provide(
        createTerminals({
          allows: host.folders.allows,
          shell: () => host.settings.current.shell ?? null,
          publish: (event, connection) => host.events.deliverTo(event, connection),
          saved: {
            write: (rows) => host.db.saveSavedTerminals(rows),
            read: () => host.db.readSavedTerminals(),
            clear: () => host.db.clearSavedTerminals(),
          },
          closing: () => host.sessions.closing,
        }),
        services,
      );
      terminals = opened;
      // A restarting host carries its terminals on when auto-resume is on; rows saved under a setting since turned
      // off are dropped instead of respawned.
      if (host.settings.current.auto_resume_on_startup) yield* opened.restoreSaved;
      else opened.discardSaved();

      // The live cross-device mesh (`peer-proxy-v1` / `peer-live-v1`), wired by ports: this host is A for its clients'
      // `mesh.call`/`mesh.subscribe`, and B for a linked peer's. Dispatch is the one `makeDispatch` below makes, read
      // through a holder because the mesh area it must contain is itself part of that dispatch.
      let proxyDispatch: Dispatch | null = null;
      const proofNonces = new NonceGuard();
      const clientIdOf = (deviceId: string | null): string =>
        deviceId === null ? "" : (host.db.devices().find((device) => device.id === deviceId)?.clientId ?? "");
      const meshLive = createMeshLive({
        sourceHostId: host.environmentId,
        events: host.events,
        ownAccess: () => peers.access(),
        peerFor: (hostId) => peers.meshPeer(hostId),
        peerSender: (caller) => peers.peerSender(caller),
        isTrustedFull: (hostId) => peers.isTrustedFull(hostId),
        clientIdOf,
        nonces: proofNonces,
        fork,
        detachConnection: (connection) => opened.detachOf(connection),
        closeConnection: (connection) => (languageServers === null ? Effect.void : languageServers.closeOf(connection)),
        clearViewing: (connection) => host.presence.clearViewing(connection),
      });
      const meshProxy = createMeshProxy({
        sourceHostId: host.environmentId,
        ownAccess: () => peers.access(),
        peerFor: (hostId) => peers.meshPeer(hostId),
        normalizeOrigin: (raw) => {
          try {
            return Effect.runSync(normalizePeerOrigin(raw));
          } catch {
            return null;
          }
        },
        clientIdOf,
        liveIdFor: (client, targetHostId, explicit) => meshLive.liveIdFor(client, targetHostId, explicit),
        dispatch: () => proxyDispatch,
        refusal: (caller) => peers.refusal("/peer-proxy", caller),
        peerSender: (caller) => peers.peerSender(caller),
        isTrustedFull: (hostId) => peers.isTrustedFull(hostId),
        liveClientFor: (liveId, sourceHostId, scopes) => meshLive.liveClientFor(liveId, sourceHostId, scopes),
        releaseClient: (connection) => {
          host.presence.clearViewing(connection);
          // Belt and braces beside the one-off terminal refusal in the proxy: whatever a one-off virtual
          // client managed to open is detached, never left bound to a connection with no socket.
          fork(opened.detachOf(connection));
        },
        nonces: proofNonces,
      });
      const meshArea: Area = (client, method, params) =>
        Effect.suspend(() => {
          if (method === "mesh.call") return meshProxy.call(client, params);
          if (method === "mesh.subscribe") return meshLive.subscribe(client, params);
          if (method === "mesh.unsubscribe") return meshLive.unsubscribe(client, params);
          return refuse("unsupported", `Unknown method ${method}.`);
        });

      // The installer's host registers nothing but itself: a plain Node would start no app at sign-in.
      const autostart = (on: boolean): Effect.Effect<void, Failure> =>
        process.versions["electron"] === undefined
          ? Effect.fail(failure("Only the desktop app can start at sign-in."))
          : setAutostart(on);
      const hostNeeds = {
        autostart,
        peers: { ...peers, shares: isSharedSetting },
        headless,
      };
      const talk = talkMethods(host);
      const devices = deviceMethods(host, hostNeeds);
      const files = fileMethods(host.folders, { home: () => homeDir() ?? "", attach: maps.attach });
      const areas = new Map<string, Area>([
        ["host", hostMethods(host, hostNeeds)],
        ["projects", projectMethods(host)],
        ["settings", settingMethods(host, hostNeeds)],
        ["devices", devices],
        ["push", devices],
        ["peers", peerMethods(hostNeeds)],
        ["replicas", copies.area],
        ["threads", threadMethods(host, { resumeAtReset: (id, on) => resumeAtReset(host, id, on) })],
        ["message", talk],
        ["queue", talk],
        ["approval", talk],
        ["question", talk],
        ["usage", usage.methods],
        ["intelligence", advice.methods],
        ["git", gitMethods(host)],
        ["files", files],
        ["fs", files],
        ["architecture", maps.methods],
        ["worktrees", worktreeMethods(host, worktrees!)],
        ["github", githubMethods(host)],
        ["harness", harnessMethods(host, { fakeAgent, terminals: opened, maintenance: sharedMaintenance })],
        [
          "platform",
          platformMethods(host, {
            publicUrl: () => publicUrl,
            httpsError: () => httpsError,
            setPublicUrl: (url, error) => {
              [publicUrl, httpsError] = [url, error];
            },
          }),
        ],
        ["skills", skills!.area],
        ["terminal", opened.area],
        ["update", updateMethods(host, { peers: hostNeeds.peers, execute })],
        ["lsp", (client, method, params) => Effect.flatMap(languageReady, (servers) => servers.call(method, params, client))],
        ["mesh", meshArea],
      ]);

      const dispatchAll = makeDispatch(host.db, areas);
      proxyDispatch = dispatchAll;

      const server: ServerNeeds = {
        db: host.db,
        auth: host.auth,
        events: host.events,
        attachments: host.attachments,
        dispatch: dispatchAll,
        fork,
        descriptor: () => descriptorOf(host, headless),
        connected: (connection, device) => host.presence.connect(connection, device),
        disconnected: (connection) =>
          Effect.suspend(() => {
            host.presence.disconnect(connection);
            host.presence.clearViewing(connection);
            host.updates.disconnect(connection);
            return Effect.andThen(
              opened.detachOf(connection),
              Effect.andThen(
                meshLive.disconnect(connection),
                Effect.suspend(() => (languageServers === null ? Effect.void : languageServers.closeOf(connection))),
              ),
            );
          }),
        revocations: devicesEpoch,
        paired: peers.paired,
        stampOf: peers.stampOf,
        peer: (path, caller, body) => {
          const refused = peers.refusal(path, caller);
          if (refused !== null) return Effect.succeed(refused);
          if (path === "/session-sync" || path === "/session-sync/v2") return copies.peerHttp(caller, body);
          if (path === "/peer-bridge") return tools.peerHttp(caller, body);
          return peers.peer(path, caller, body);
        },
        peerProxy: (caller, tokenHash, body) => meshProxy.serve(caller, tokenHash, body),
        peerLive: (socket, caller, tokenHash, stillPaired) => {
          if (peers.refusal("/peer-live", caller) !== null) {
            socket.close();
            return;
          }
          meshLive.handleSocket(
            {
              send: (data, onFlushed) => socket.send(data, onFlushed),
              close: () => socket.close(),
              onMessage: (callback) => socket.on("message", (data) => callback(data instanceof Buffer ? data.toString("utf8") : "")),
              onClose: (callback) => socket.on("close", () => callback()),
              ...(socket.ping === undefined ? {} : { ping: () => socket.ping!() }),
              ...(socket.onPong === undefined ? {} : { onPong: (callback: () => void) => socket.onPong!(callback) }),
              ...(socket.terminate === undefined ? {} : { terminate: () => socket.terminate!() }),
              ...(socket.bufferedAmount === undefined ? {} : { bufferedAmount: () => socket.bufferedAmount!() }),
            },
            caller,
            tokenHash,
            stillPaired,
          );
        },
        image: (path) =>
          guardedImage(host.folders, path, isReservedFolder).pipe(Effect.mapError((error) => refuse("forbidden", error.message))),
        endForUpdate: needs.parent ? null : Effect.andThen(host.sessions.prepareUpdate, Effect.sync(needs.endRequested)),
        remoteAccess: () => host.settings.current.tailscale_serve,
      };
      const address = yield* Scope.provide(serve(server, bind, allowAnyBind), services);
      listening = address;

      /**
       * Puts a loopback host on the tailnet: a listener on the Tailscale address and, with `https`, `tailscale serve`, so
       * hosted web clients get a trusted certificate. The host may start before the network is up, so it keeps looking
       * until Tailscale connects rather than checking once and staying off the tailnet until the next restart.
       */
      const exposeOnTailnet = (https: boolean): Effect.Effect<void> =>
        Effect.gen(function* () {
          let [listens, serves, httpsTries] = [false, !https, 0];
          while (!(listens && serves)) {
            const info = yield* tailscaleInfo;
            if (!info.installed) return;
            let moved = false;
            if (info.connected) {
              // A tailnet without an IPv4 address for this machine has nothing to bind; one that has it can still refuse a
              // bind for a moment while the interface comes up, so that is tried again.
              const ip = info.ipv4;
              if (ip === null) listens = true;
              else if (!listens) {
                const bound = yield* Scope.provide(serve(server, { ip, port: TAILNET_PORT }, false), services).pipe(
                  Effect.catch((error) =>
                    Effect.andThen(
                      Effect.logWarning("the tailnet port is taken, so another is used", { why: error.message }),
                      Scope.provide(serve(server, { ip, port: 0 }, false), services),
                    ),
                  ),
                  Effect.option,
                );
                if (bound._tag === "Some") {
                  remote = bound.value;
                  [listens, moved] = [true, true];
                }
              }
              // Without MagicDNS there is no name to serve HTTPS on.
              if (!serves && info.dnsName === null) serves = true;
              if (!serves && info.dnsName !== null) {
                // Retry a few times in case Tailscale is still waking up, then stop and keep the error for Settings so
                // a tailnet config problem (HTTPS certs off, say) does not spin forever.
                httpsTries++;
                yield* serveHttps(address.port, info.dnsName).pipe(
                  Effect.match({
                    onSuccess: (url) => {
                      [publicUrl, httpsError, serves, moved] = [url, null, true, true];
                    },
                    onFailure: (error) => {
                      [publicUrl, httpsError] = [null, error.message];
                      if (httpsTries >= 3) serves = true;
                    },
                  }),
                );
              }
            }
            // Peers recorded the address this host had until now, which they may not be able to reach.
            if (moved) peers.schedulePush();
            if (!(listens && serves)) yield* Effect.sleep(TAILNET_RETRY);
          }
        });
      // The listener follows loopback and tailscale_serve; HTTPS Serve is skipped whenever
      // M4CODE_ACP_SERVER or M4CODE_NO_TAILSCALE is set, so fake-agent or throwaway hosts never repoint the machine's tailnet address.
      const tailnet = tailnetPlan(isLoopback(address.ip), host.settings.current.tailscale_serve, process.env);
      if (tailnet.listen) {
        forkAfterReturn(exposeOnTailnet(tailnet.https));
      }

      const url = `ws://${showAddress(address)}/ws`;
      yield* Effect.try({
        try: () =>
          writeAdvert(advertPath(data), { url, http: `http://${showAddress(address)}`, token: host.auth.bootstrap, pid: process.pid }),
        catch: (error) => failure(`Could not write ${advertPath(data)}: ${messageOf(error)}`, error),
      }).pipe(
        // A window reads the token there; a host of its own serves its paired devices without it.
        Effect.catch((error) => (needs.parent ? Effect.fail(error) : Effect.logWarning("could not advertise this host", { why: error.message }))),
      );

      yield* Scope.provide(Effect.forkScoped(jobs(host)), services);
      yield* Scope.provide(Effect.forkScoped(forwardHex(host)), services);
      yield* Scope.provide(github.start, services);
      yield* Scope.provide(
        startWatching({
          roots: () => host.db.projects().map((project) => project.path),
          publish: (event) => host.events.publish(event),
        }),
        services,
      );
      yield* Scope.provide(Effect.forkScoped(usage.poll), services);
      yield* Scope.provide(peers.start, services);
      yield* Scope.provide(tools.start, services);
      // A thread starting, stopping or closing may free a harness a deferred install is waiting for.
      yield* Scope.provide(
        Effect.acquireRelease(
          Effect.sync(() =>
            host.events.subscribe(({ event }) => {
              if (event.type === "thread" || event.type === "threadRemoved") harnessUpdater.onThreadsChanged();
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
        services,
      );
      forkAfterReturn(machineKind.pipe(Effect.flatMap(rememberMachine)));
      const reapIdle = Effect.suspend(() => {
        if (pool === null) return Effect.succeed(0);
        return Effect.promise(() => import("./lsp/pool.ts")).pipe(
          Effect.flatMap(({ IDLE_TTL_MS }) => pool!.reapIdle(IDLE_TTL_MS)),
        );
      });
      yield* Scope.provide(Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(LSP_REAP), reapIdle))), services);

      forkAfterReturn(
        Effect.sync(() => {
          host.harnesses.refresh();
          host.harnesses.refreshModels();
        }),
      );
      // Carry on the sessions a previous host stopped mid-turn first, before anything else waiting.
      resumeOnStartup(host);
      // The restored terminals are served now, so the rows that brought them back have done their job. A start that
      // failed before this point left them saved for the next one.
      if (host.settings.current.auto_resume_on_startup) opened.commitSaved();
      // Deliver any messages that were queued before the previous host stopped, once each. Not what the user stopped.
      for (const id of host.db.threadsWithQueuedMessages()) {
        if (!queueStopped(host.db, id)) host.sessions.start(id);
      }
      // And the reports that host still owed, after what was queued is on its way.
      children!.resume();
      // Point the sign-in entry at this program again, in case the app moved since it was registered.
      if (host.settings.current.start_on_login) {
        fork(Effect.catch(autostart(true), (error) => Effect.logWarning("could not refresh the sign-in entry", { why: error.message })));
      }
      const stop = Effect.suspend(() => {
        // Save each session first, then end its agent at once instead of waiting out the polite EOF grace for every
        // program a turn left running. Every scope's connections and terminals see the countdown.
        const release = beginForcedShutdown();
        return stopSessions.pipe(
          Effect.tap((stopped) => (stopped ? Effect.void : Effect.logWarning("a session did not stop in time"))),
          // Save the live terminals for the next start before every PTY dies with the host. A failure here must
          // not skip closing them: the host is going away either way.
          Effect.andThen(
            Effect.sync(() => {
              if (host.settings.current.auto_resume_on_startup || host.sessions.updateApproved) opened.snapshot();
            }).pipe(Effect.catchDefect((defect) => Effect.logWarning(`could not save the open terminals: ${messageOf(defect)}`))),
          ),
          // Every PTY dies with the host, detached ones included, and their reaper timers with them. Closing the
          // services scope would do it too; doing it here first keeps the countdown honest about what still runs.
          Effect.andThen(opened.closeAll),
          Effect.andThen(close),
          Effect.ensuring(Effect.sync(release)),
        );
      });
      return { kind: "started", host, address, stop } satisfies Started;
    });

    return yield* whole.pipe(
      // A broken store or a bad row is a failure to start, said in words, not a stack trace.
      Effect.catchDefect((defect) => Effect.fail(failure(messageOf(defect), defect))),
      Effect.onError(() => close),
    );
  });

/** How long the host has to end everything before the process goes anyway. */
const END_WITHIN_MS = 10_000;

/** Runs the `--host` CLI process. Bundled in one chunk with `start` so cold boot loads one file instead of dozens. */
export async function runHost(argv: readonly string[]): Promise<never> {
  const parent = argv.includes("--parent");
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  const tell = (message: Readonly<Record<string, unknown>>): void => {
    if (parent) process.stdout.write(`${JSON.stringify(message)}\n`);
  };
  const exit = (code: number): Promise<never> =>
    new Promise(() => {
      setTimeout(() => process.exit(code), 1_000);
      process.stdout.write("", () => process.exit(code));
    });
  const refuseExit = (words: string, code: number): Promise<never> => {
    tell({ m4code: "error", message: words });
    process.stderr.write(`m4code: ${words}\n`);
    return exit(code);
  };

  const options = readOptions(argv);
  if ("message" in options) return refuseExit(options.message, 2);
  process.env["M4CODE_DATA_DIR"] = options.data;
  logging.init(options.data, "host");
  for (const [method, level] of [["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"], ["debug", "DEBUG"]] as const) {
    console[method] = (...words: unknown[]) => logging.log(level, words.map(String).join(" "));
  }
  process.on("uncaughtException", (error) => logging.log("ERROR", "something broke", { error: String(error.stack ?? error) }));
  process.on("unhandledRejection", (reason) => logging.log("ERROR", "a promise was not handled", { error: String(reason) }));
  prepareChildEnv();
  delete process.env["ELECTRON_RUN_AS_NODE"];
  process.env["NODE_USE_ENV_PROXY"] = "1";
  (http as unknown as { setGlobalProxyFromEnv?: () => void }).setGlobalProxyFromEnv?.();

  // Set once the host has started: a recorded update swap runs on the way out, and the exit code tells systemd to restart.
  let exitSwap: (() => boolean) | null = null;
  let requestEnd!: () => void;
  const ending = new Promise<void>((resolve) => {
    requestEnd = () => {
      setTimeout(() => {
        logging.log("WARN", "the host did not end in time");
        if (process.platform !== "win32") return process.exit(exitSwap?.() === true ? 75 : 1);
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

  const logged = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, logging.layer));
  const outcome = await logged(
    Effect.match(start({ options, parent, endRequested: () => void setTimeout(end, 100) }), {
      onFailure: (error) => ({ kind: "failed", message: error.message }) as const,
      onSuccess: (result) => result,
    }),
  );
  if (outcome.kind === "failed") {
    logging.log("ERROR", "the host did not start", { why: outcome.message });
    return refuseExit(outcome.message, 1);
  }
  if (outcome.kind === "attach") {
    tell({ m4code: "attach", url: outcome.url });
    process.stderr.write(`m4code: another m4code already serves this data folder at ${outcome.url}.\n`);
    return exit(1);
  }

  const { host, address, stop } = outcome;
  exitSwap = () => host.updates.swapOnExit();
  const base = `http://${showAddress(address)}`;
  host.events.subscribe(({ event, pushed }) => {
    if (event.type !== "notify" || pushed) return;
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
  // Run any recorded swap; exiting non-zero is what makes systemd start the new version (Restart=on-failure).
  return exit(exitSwap?.() === true ? 75 : 0);
}
