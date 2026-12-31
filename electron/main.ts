/**
 * The desktop app: one window and a tray around the host, which runs as a child of this program. Everything the product
 * does goes through the host's socket; this process only shows it, tells the user about it and keeps it up to date.
 */
import { spawn } from "node:child_process";
import { enableCompileCache } from "node:module";
import { join, resolve } from "node:path";

import { app, BrowserWindow, dialog, Menu, net, Notification, powerMonitor, protocol, screen, session, shell } from "electron";

import { readAdvert } from "../host/core/advert.ts";
import { acquireLock, appDataDir, type FolderLock } from "../host/datadir.ts";
import { init as initLog, log } from "../host/logging.ts";
import { OPEN_THREAD } from "../src/platform/electron/bridge.ts";
import { Attention, IDLE_SECONDS, REFRESH_MS } from "./attention.ts";
import { followHost, type HostState } from "./host-link.ts";
import { type Connection, type HostNotice, HostSupervisor } from "./host-process.ts";
import { identity, registersScheme } from "./identity.ts";
import { type Handlers, serveBridge, textArgument } from "./ipc.ts";
import { menuTemplate } from "./menu.ts";
import { backupDatabase, Moved, storageScript, tauriWindowState } from "./migrate.ts";
import { revealFolder } from "./reveal.ts";
import { allowsPermission, isExternal, originOf } from "./security.ts";
import { readTauriStorage, removeStorageCopy } from "./storage-import.ts";
import { createTray } from "./tray.ts";
import { canUpdateFeed, updateFeed } from "./update/config.ts";
import { bundleOf, installMac } from "./update/install-mac.ts";
import { targetsFor } from "../host/update/manifest.ts";
import { cleanOldUpdateFolders, runWindowsInstaller, ShellUpdater, Updater } from "./update/updater.ts";
import { webFiles } from "./web.ts";
import { type AppWindow, clientFolder, createWindow, saveWindowState } from "./window.ts";
import { onScreen, scaled } from "./window-state.ts";

const SCHEME = "m4code-window";
/** The flag the sign-in entry starts the app with: no window, only the tray. */
const HIDDEN_FLAG = "--hidden";
/** What the host answers itself: `m4code --host` and the helpers, run through the app's own program. */
const HOST_MODES = new Set(["--host", "--version", "--acp", "--mcp-title"]);
const UPDATE_BUSY_STATUS = 409;

const argv = process.argv.slice(app.isPackaged ? 1 : 2);
const hostScript = join(import.meta.dirname, "host.mjs");
const hostEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ELECTRON_RUN_AS_NODE: "1" });

// Chromium's own files. Electron would put them in `m4code`, which on macOS is the folder the host keeps its data in.
app.setName(identity.name);
const windowData = join(app.getPath("appData"), identity.appId, "window");
app.setPath("userData", windowData);
try {
  enableCompileCache(join(windowData, "compile-cache"));
} catch {
  // Compile cache is optional; never block startup if unwritable.
}

/** Run the host with these arguments on this process's own input and output, and end as it ends. */
function runHost(args: readonly string[]): void {
  const child = spawn(process.execPath, [hostScript, ...args], { env: hostEnv(), stdio: "inherit", windowsHide: true });
  child.once("error", (error) => {
    process.stderr.write(`m4code: ${error.message}\n`);
    app.exit(1);
  });
  child.once("close", (code) => app.exit(code ?? 1));
}

/** `--selfcheck`: what the packaged program can do, with its version and how long the host took to answer. */
function selfcheck(): void {
  const started = performance.now();
  const child = spawn(process.execPath, [hostScript, "--selfcheck"], { env: hostEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  child.once("close", (code) => {
    process.stdout.write(`${JSON.stringify({ version: app.getVersion(), hostMs: Math.round(performance.now() - started), code, output })}\n`);
    app.exit(code ?? 1);
  });
}

function dataFolder(): string {
  const at = argv.indexOf("--data");
  const asked = at < 0 ? undefined : argv[at + 1];
  if (asked !== undefined) return resolve(asked);
  // A spike never shares the dev build's data, even by accident.
  return identity.flavor === "spike" ? join(app.getPath("userData"), "..", "data") : appDataDir();
}

async function desktop(): Promise<void> {
  const data = dataFolder();
  const userData = app.getPath("userData");
  // Only an unpackaged build that is not a release loads its pages from a dev server.
  const devUrl = identity.flavor !== "release" && !app.isPackaged ? process.env["M4CODE_DEV_URL"] : undefined;
  const origin = devUrl === undefined ? `${SCHEME}://app` : originOf(devUrl)!;
  const icons = join(import.meta.dirname, "..", "build", "icons");
  const stateFile = join(userData, "window-state.json");
  const hidden = argv.includes(HIDDEN_FLAG);
  initLog(data, "app");

  void removeStorageCopy(userData);
  const moved = new Moved(userData);
  if (!moved.has("database")) {
    // Before the new host opens it. Without a copy there is no way back, so the app does not start without one.
    const copy = await backupDatabase(data);
    if (copy !== null) log("INFO", "kept a copy of the database", { copy });
    moved.done("database");
  }

  let window: AppWindow | null = null;
  /** Whether the user is at the computer, made once the window exists; `follow` reads it when it runs. */
  let attention: Attention | null = null;
  /** The timer re-reading attention, cleared when the app leaves so it cannot fire into a closing shell. */
  let attentionTimer: NodeJS.Timeout | null = null;
  /** The shell's own update state machine, made once the updater exists; `follow` reads it when it runs. */
  let shellUpdater: ShellUpdater | null = null;
  let state: HostState = { working: [], closeToTray: true, autoResumeOnStartup: false };
  let unfollow: (() => void) | null = null;
  /** The sessions are stopped or being stopped, and the app is on its way out. */
  let leaving: Promise<void> | null = null;
  let left = false;
  let asking = false;
  const notices = new Set<Notification>();

  const show = () => window?.show();
  const tray = createTray({ name: identity.name, icons, show });
  /** Follows the host's sessions and settings; resolves once it has heard them. */
  const follow = (connection: Connection): Promise<void> => {
    unfollow?.();
    // An attached window never receives the host's notices (they go to the process that runs the host), so it
    // reports no attention: its `active` would hold the phone push back with nobody to show the notice.
    const reported = connection.attached ? undefined : (attention ?? undefined);
    return new Promise((heard) => {
      unfollow = followHost(connection, (next) => {
        state = next;
        // Another process's sessions are not this app's to count, and its window keeps the icon whatever they are set to.
        if (connection.attached) tray(true, 0);
        else tray(next.closeToTray, next.working.length);
        heard();
      }, reported, undefined, shellUpdater ?? undefined);
    });
  };

  const notify = (notice: HostNotice) => {
    // Suppress only while the window is in front *and* the user is active: walking away from a focused window
    // (idle five minutes or locked) must still alert, here and on the phone.
    if (attention?.current().visible === true) return;
    const shown = new Notification({ title: notice.title, body: notice.body });
    // Kept until it is gone, or its click is never heard.
    notices.add(shown);
    shown.on("click", () => {
      notices.delete(shown);
      show();
      if (notice.threadId !== null) window?.window.webContents.send(OPEN_THREAD, notice.threadId);
    });
    shown.on("close", () => notices.delete(shown));
    shown.show();
  };

  const relaunchVisible = () => {
    // Strip --hidden so a user-requested restart (update or crash recovery) always opens a window even if started at sign-in.
    app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== HIDDEN_FLAG) });
  };

  // The desktop app runs one host; clean up leftover Windows update temp folders from earlier installs.
  if (process.platform === "win32") void cleanOldUpdateFolders();

  const giveUp = (why: string) => {
    // Nothing runs any more, so quitting has nothing to ask about.
    state = { ...state, working: [] };
    void dialog
      .showMessageBox({ type: "error", title: identity.name, message: "m4code keeps stopping.", detail: why, buttons: ["Restart m4code", "Quit"] })
      .then(({ response }) => {
        if (response === 0) relaunchVisible();
        app.quit();
      });
  };
  const port = argv.indexOf("--port");
  const supervisor = new HostSupervisor({
    command: {
      program: process.execPath,
      args: [hostScript, "--host", "--parent", "--data", data, ...(port < 0 ? [] : argv.slice(port, port + 2))],
      env: hostEnv(),
    },
    token: () => readAdvert(data)?.token ?? null,
    log: (level, message) => log(level, message),
    notify,
    restarted: (connection) => {
      void follow(connection);
      // The new host has a new token, which the page only asks for as it loads.
      window?.window.webContents.reload();
    },
    gaveUp: giveUp,
  });
  const hostReady = supervisor.start();
  const attached = () => supervisor.connection?.attached === true;

  /** Stop everything that runs for this app, then let it end. */
  const finish = () => {
    leaving ??= (async () => {
      if (attentionTimer !== null) {
        clearInterval(attentionTimer);
        attentionTimer = null;
      }
      unfollow?.();
      await supervisor.stop();
      left = true;
      app.quit();
    })();
  };
  /** Quit, asking first when it would stop running turns and naming them. */
  const quit = () => {
    if (attached() || state.working.length === 0 || state.autoResumeOnStartup) return finish();
    if (asking) return;
    asking = true;
    show();
    const list = state.working.map((title) => `• ${title}`).join("\n");
    void dialog
      .showMessageBox(window!.window, {
        type: "warning",
        title: "Stop running sessions?",
        message: `Quitting stops these running sessions:\n\n${list}`,
        buttons: ["Quit and stop them", "Keep running"],
        cancelId: 1,
        noLink: true,
      })
      .then(({ response }) => {
        asking = false;
        if (response === 0) finish();
      });
  };
  app.on("before-quit", (event) => {
    if (left) return;
    event.preventDefault();
    if (leaving === null) quit();
  });

  const onClose = () => {
    // Another process owns the sessions, so this window holds nothing worth keeping.
    if (attached()) return app.quit();
    if (state.closeToTray) window!.window.hide();
    else app.quit();
  };

  if (devUrl === undefined) {
    const serve = webFiles(clientFolder());
    protocol.handle(SCHEME, async (request) => {
      const { status, headers, body } = await serve(request.url);
      return new Response(body as BodyInit | null, { status, headers });
    });
  }
  session.defaultSession.setPermissionRequestHandler((_contents, permission, done, details) =>
    done(allowsPermission(permission, details.requestingUrl, origin)),
  );
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requester) => allowsPermission(permission, requester, origin));

  if (!moved.has("window")) {
    const old = tauriWindowState(app.getPath("appData"), identity.appId);
    if (old !== null) {
      // Tauri kept physical pixels. Windows converts them per monitor; elsewhere the main monitor's scale is the guess.
      const factor = screen.getPrimaryDisplay().scaleFactor;
      const converted = scaled(old, (rect) =>
        process.platform === "win32"
          ? screen.screenToDipRect(null, rect)
          : { x: rect.x / factor, y: rect.y / factor, width: rect.width / factor, height: rect.height / factor },
      );
      saveWindowState(stateFile, onScreen(converted, screen.getAllDisplays().map((display) => display.workArea)));
    }
    moved.done("window");
  }

  window = createWindow({
    title: identity.name,
    icon: join(icons, process.platform === "win32" ? "icon.ico" : "icon.png"),
    preload: join(import.meta.dirname, "preload.cjs"),
    origin,
    stateFile,
    devTools: identity.flavor !== "release",
  });
  const main = window.window;
  main.on("close", (event) => {
    if (leaving !== null) return;
    event.preventDefault();
    onClose();
  });

  // Whether the user is at the computer, which the host reads to route a notice to this desktop or to the phone. The
  // idle state raises no event, so a timer reads it again; focus, blur and the lock events are immediate.
  const tracked = new Attention({
    focused: () => !main.isDestroyed() && main.isFocused(),
    idleState: () => powerMonitor.getSystemIdleState(IDLE_SECONDS),
  });
  attention = tracked;
  powerMonitor.on("lock-screen", () => tracked.lock(true));
  powerMonitor.on("unlock-screen", () => tracked.lock(false));
  main.on("focus", () => tracked.refresh());
  main.on("blur", () => tracked.refresh());
  attentionTimer = setInterval(() => tracked.refresh(), REFRESH_MS);

  let lockHeld: FolderLock | null = null;
  const restartHost = async () => {
    lockHeld?.release();
    lockHeld = null;
    try {
      void follow(await supervisor.start());
      main.webContents.reload();
    } catch (error) {
      // Said on its own, so that why the update failed still reaches the page.
      giveUp(error instanceof Error ? error.message : String(error));
    }
  };
  /** End the host for an update: by its pipe, or over HTTP when another process runs it. */
  const stopForUpdate = async (): Promise<() => Promise<void>> => {
    const current = supervisor.connection;
    if (current === null) throw new Error("The host is not running. Try again once it is back.");
    if (current.attached) {
      const url = new URL("/desktop-update", current.url.replace(/^ws/, "http"));
      if (!["127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Stop the separately bound m4code host before updating.");
      // A successful shutdown can close the socket before its answer arrives, so the folder's lock is the proof.
      const answer = await net.fetch(url.href, { method: "POST", headers: { authorization: `Bearer ${current.token}` }, signal: AbortSignal.timeout(8_000) }).catch(() => null);
      if (answer !== null && answer.status === UPDATE_BUSY_STATUS) {
        let detail = "";
        try {
          const body = (await answer.text()).trim();
          if (body !== "") {
            try {
              const parsed = JSON.parse(body) as { error?: unknown };
              detail = typeof parsed.error === "string" && parsed.error.trim() !== "" ? parsed.error.trim() : body;
            } catch {
              detail = body;
            }
          }
        } catch {
          // Keep the default message when the body cannot be read.
        }
        throw new Error(detail !== "" ? detail : "Stop the active sessions and terminals, then choose Restart and update again.");
      }
      if (answer !== null && answer.status !== 204) throw new Error("Stop the older background host, then choose Restart and update again.");
      lockHeld = await acquireLock(data, 12_000);
      if (lockHeld === null) throw new Error("The background host is still running. Stop it and try again.");
      unfollow?.();
      return restartHost;
    }
    const why = await supervisor.prepareUpdate();
    if (why !== null) throw new Error(why);
    unfollow?.();
    await supervisor.stop();
    return restartHost;
  };

  const updater = new Updater({
    source: () => ({
      ...updateFeed(identity, app.isPackaged, process.env.M4CODE_UPDATE_ENDPOINT, process.env.M4CODE_UPDATE_KEY),
      current: app.getVersion(),
      targets: targetsFor(process.platform, process.arch),
      // Chromium's fetch, which follows the system's proxy.
      fetch: (url, init) => net.fetch(url as string, init),
    }),
    stopForUpdate,
    install: async (bytes, version) => {
      if (process.platform === "win32") return runWindowsInstaller(bytes, version);
      if (process.platform === "darwin") return installMac(bytes, bundleOf(process.execPath));
      throw new Error("m4code cannot update itself on this system.");
    },
    restart: () => {
      // The Windows installer starts the app again itself.
      if (process.platform !== "win32") relaunchVisible();
      app.exit(0);
    },
  });

  shellUpdater = new ShellUpdater({
    updater,
    version: app.getVersion(),
    canUpdate: canUpdateFeed(identity, app.isPackaged, process.env.M4CODE_UPDATE_ENDPOINT, process.env.M4CODE_UPDATE_KEY),
  });

  const handlers: Handlers = {
    connection: async () => {
      const current = supervisor.connection ?? (await hostReady);
      return { url: current.url, token: current.token };
    },
    openExternal: async (url) => {
      const asked = textArgument(url);
      if (!isExternal(asked)) throw new Error(`Refusing to open ${asked}`);
      await shell.openExternal(asked);
    },
    revealFolder: async (path) => {
      if (process.platform !== "win32") throw new Error("Refused.");
      revealFolder(textArgument(path));
    },
    notify: async (title, body) => {
      new Notification({ title: textArgument(title), body: textArgument(body) }).show();
    },
    pickFolder: async () => {
      const picked = await dialog.showOpenDialog(main, { properties: ["openDirectory", "createDirectory"] });
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
    },
    minimize: async () => main.minimize(),
    toggleMaximize: async () => (main.isMaximized() ? main.unmaximize() : main.maximize()),
    close: async () => main.close(),
  };
  serveBridge(handlers, () => (main.isDestroyed() ? null : main), origin);

  app.on("second-instance", (_event, args) => {
    if (!args.includes(HIDDEN_FLAG)) show();
  });
  // macOS: a link, or the Dock icon.
  app.on("open-url", (event) => {
    event.preventDefault();
    show();
  });
  app.on("activate", show);

  tray(true, 0);
  const heard = hostReady.then((connection) => follow(connection));

  if (devUrl === undefined && !moved.has("storage")) {
    try {
      const entries = await readTauriStorage(identity.appId, userData);
      if (entries.length > 0) {
        await main.loadURL(`${origin}/__blank`);
        await main.webContents.executeJavaScript(storageScript(entries));
        // Chromium writes it some seconds later, and a step marked done is never run again.
        session.defaultSession.flushStorageData();
        log("INFO", "took over the old app's web storage", { keys: entries.length });
      }
      moved.done("storage");
    } catch (error) {
      // The next start tries again; the app works meanwhile, only unpaired.
      log("ERROR", "could not read the old app's web storage", { why: String(error) });
    }
  }
  const pageUrl = devUrl ?? `${origin}/`;
  if (hidden) {
    // Without a tray icon to open it from, a hidden window could only be reached by launching m4code again.
    await hostReady;
    await Promise.race([heard, new Promise((done) => setTimeout(done, 5_000))]);
    if (!attached() && !state.closeToTray) main.once("ready-to-show", show);
    await main.loadURL(pageUrl);
  } else {
    // Load the window concurrently with the host starting so Chromium parses and paints while Node initializes.
    main.once("ready-to-show", show);
    const loaded = main.loadURL(pageUrl);
    await Promise.all([hostReady, loaded]);
  }
}

/** A second start hands its arguments to the first and ends. */
function start(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }]);
  if (!app.requestSingleInstanceLock()) return app.quit();
  if (process.platform === "win32") app.setAppUserModelId(identity.appId);
  // On macOS the bundle's `Info.plist` names the scheme too.
  if (registersScheme(identity, app.isPackaged)) {
    if (app.isPackaged) app.setAsDefaultProtocolClient(identity.scheme);
    else if (process.argv[1] !== undefined) app.setAsDefaultProtocolClient(identity.scheme, process.execPath, [resolve(process.argv[1])]);
  }
  const menu = menuTemplate(process.platform, identity.name, identity.flavor !== "release");
  Menu.setApplicationMenu(menu === null ? null : Menu.buildFromTemplate(menu));
  app.on("window-all-closed", () => undefined);

  // Not a top-level await: Electron is not ready until this file has finished loading.
  void app
    .whenReady()
    .then(desktop)
    .catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      log("ERROR", "the app did not start", { why });
      process.stderr.write(`m4code: ${why}\n`);
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
      dialog.showErrorBox(`${identity.name} could not start`, why);
      app.exit(1);
    });
}

const mode = argv.find((arg) => HOST_MODES.has(arg) || arg === "--selfcheck");
if (mode === "--selfcheck") selfcheck();
else if (mode !== undefined) runHost(argv.slice(argv.indexOf(mode)));
else start();
