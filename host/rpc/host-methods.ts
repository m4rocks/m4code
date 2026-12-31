import { basename } from "node:path";

import { Effect } from "effect";

import type { HostDescriptor } from "@/protocol/HostDescriptor";
import type { Harness } from "@/protocol/Harness";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerInvite } from "@/protocol/PeerInvite";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { UpdateCommand, UpdateState, UpdateTarget } from "@/protocol/UpdateState";
import type { Welcome } from "@/protocol/Welcome";

import { firstBytes } from "../base/text.ts";
import { type Failure, refuse, RpcError } from "../base/errors.ts";
import { CAPABILITIES, PROTOCOL_VERSION, versionRefusal } from "../base/protocol.ts";
import { VERSION } from "../base/version.ts";
import { devicesOf } from "../core/devices.ts";
import type { SettingUpdate } from "../core/settings.ts";
import { hexInstalled } from "../hex/captures.ts";
import { isChatFolder } from "../threads/chats.ts";
import type { Host } from "../host.ts";
import { homeDir } from "../platform/paths.ts";
import { access as readAccess } from "../peers/network.ts";
import { parseSubscription } from "../push.ts";
import { allowsScope } from "../server/auth.ts";
import type { Client } from "../server/client.ts";
import * as d from "../store/decode.ts";
import { hardware } from "../peers/wire.ts";
import { clientKind } from "../store/wire.ts";
import { projectsOf, publishProjects } from "../threads/create.ts";
import type { Area } from "./dispatch.ts";
import { notFound, read, readId } from "./params.ts";

/** What this host says of itself to anyone who asks. */
export const descriptorOf = (host: Host, headless = false): HostDescriptor => ({
  environmentId: host.environmentId,
  hostName: host.hostName,
  address: host.network.address(),
  protocolVersion: PROTOCOL_VERSION,
  version: VERSION,
  // "hex-annotate" only where Hex is installed, so clients offer its button only there.
  capabilities: [...CAPABILITIES, ...(headless ? ["headless"] : []), ...(hexInstalled() ? ["hex-annotate"] : [])],
  pairingOpen: host.auth.pairingOpen,
  machine: hardware(host.machine),
});

export interface HostMethodsNeeds {
  readonly peers: PeerCalls;
  /** Register or remove the entry that starts m4code at sign-in. */
  readonly autostart: (on: boolean) => Effect.Effect<void, Failure>;
  /** This host runs without a desktop window. */
  readonly headless?: boolean;
}

/** What `peers.*` asks of the links to other desktops. */
export interface PeerCalls {
  readonly list: () => readonly PeerSummary[];
  /** What this computer itself may do in the network. */
  readonly access: () => NetworkAccess;
  /** `access` is what the other computer gets; this one always gets full access to it. */
  readonly link: (address: string, code: string, access: NetworkAccess) => Effect.Effect<PeerSummary, RpcError>;
  /** Removes a computer from the whole network, or makes this one leave when it names itself. */
  readonly unlink: (hostId: string) => Effect.Effect<void, RpcError>;
  readonly setAccess: (hostId: string, access: NetworkAccess) => Effect.Effect<void, RpcError>;
  /** A phone, browser or window paired here with a code the user read, and has said who it is. */
  readonly clientJoined: (clientId: string, name: string) => void;
  /** Whether a phone or browser was removed from the network, and not paired by hand since. */
  readonly clientRemoved: (clientId: string) => boolean;
  /** The user removed a client: every computer voids its pairings. */
  readonly removeClient: (clientId: string, name: string) => void;
  readonly sync: Effect.Effect<void>;
  /** `local`: this machine's own window asks. */
  readonly invite: (hostId: string, local: boolean) => Effect.Effect<PeerInvite, RpcError>;
  /** Whether linked desktops share this setting. */
  readonly shares: (path: string) => boolean;
  /** Run an update action on a directly linked peer, for its app, one coding agent, or both. */
  readonly updatePeer: (
    hostId: string,
    action: UpdateCommand,
    options?: { harness?: Harness; target?: UpdateTarget },
  ) => Effect.Effect<UpdateState, RpcError>;
}

/** `host.*`: the greeting, and which window is in front. */
export const hostMethods =
  (host: Host, needs: HostMethodsNeeds): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      if (method === "host.visibility") {
        // `active` is the desktop shell's report that its user is at the computer; a client that never sends it (a
        // browser tab) leaves its connection's active state untouched.
        const { visible, active } = yield* read(params, (p) => ({ visible: d.required(p, "visible", d.boolean), active: d.maybe(p, "active", d.boolean) }));
        if (!client.isGone()) {
          host.presence.setVisible(client.connection, visible);
          if (active !== null) host.presence.setActive(client.connection, active);
        }
        return null;
      }
      if (method !== "host.hello") return yield* refuse("unsupported", `Unknown method ${method}.`);
      return yield* hello(host, needs, client, params);
    });

const hello = (host: Host, needs: HostMethodsNeeds, client: Client, params: unknown): Effect.Effect<Welcome, RpcError> =>
  Effect.gen(function* () {
    const { db, events, harnesses, live, settings } = host;
    const outdated = versionRefusal(params);
    if (outdated !== null) return yield* outdated;
    const said = d.isObject(params) ? params : {};
    if (client.identity.device !== null) {
      const id = said["clientId"];
      // Bounded, since it is stored and passed on to every linked desktop.
      const clientId = typeof id === "string" && id !== "" && Buffer.byteLength(id) <= 64 ? id : null;
      db.setDeviceClient(client.identity.device, d.attempt(clientKind, said["clientKind"]), clientId);
      if (clientId !== null && host.auth.takeManual(client.identity.device)) {
        const sent = said["deviceName"];
        const deviceName =
          typeof sent === "string" && sent.trim() !== ""
            ? firstBytes(sent.trim(), 200)
            : (db.devices().find((device) => device.id === client.identity.device)?.name ?? "");
        needs.peers.clientJoined(clientId, deviceName);
      } else if (clientId !== null && needs.peers.clientRemoved(clientId)) {
        db.revokeDevice(client.identity.device);
        return yield* refuse("unauthorized", "This device was removed from the network. Pair it again.");
      }
    }
    client.appends = said["appends"] === true;
    client.lazyImages = said["lazyImages"] === true;
    // Read before the rows, so an event numbered past it may hold something they do not.
    const { seq, bootId } = events;
    const ifBootId = typeof said["ifBootId"] === "string" ? said["ifBootId"] : null;
    const ifSeq = typeof said["ifSeq"] === "number" ? said["ifSeq"] : null;
    const unchanged = ifBootId !== null && ifBootId === bootId && ifSeq !== null && ifSeq === seq;
    return {
      host: descriptorOf(host, needs.headless === true),
      home: homeDir() ?? "",
      projects: unchanged ? [] : projectsOf(host),
      threads: unchanged ? [] : db.threads().map((thread) => live.decorate(thread)),
      harnesses: [...harnesses.atOnce],
      usage: [...host.usageWindows()],
      settings: settings.value,
      peers: [...needs.peers.list()],
      access: needs.peers.access(),
      update: host.updates.state,
      seq,
      bootId,
      ...(unchanged ? { threadsUnchanged: true } : {}),
    };
  });

/** `projects.*`. */
export const projectMethods =
  (host: Host): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      const { db, folders } = host;
      switch (method) {
        case "projects.add": {
          const asked = yield* read(params, (p) => d.required(p, "path", d.string));
          // A folder outside home becomes a trusted project, so it takes the scope that means "this device runs things on
          // this machine", not the plain write scope.
          const path = yield* folders.workspace(asked, allowsScope(client.identity, "orchestrate"));
          if (isChatFolder(host, path)) return yield* refuse("bad_request", "That folder belongs to a session with no project.");
          const id = db.addProject(path, basename(path) || path, true);
          publishProjects(host);
          host.syncSkills(null);
          return projectsOf(host).find((project) => project.id === id) ?? (yield* notFound("project"));
        }
        case "projects.remove":
          db.removeProject(yield* readId(params));
          publishProjects(host);
          host.syncSkills(null);
          return null;
        case "projects.update": {
          const { id, name, trusted } = yield* read(params, (p) => ({
            id: d.required(p, "id", d.string),
            name: d.maybe(p, "name", d.string),
            trusted: d.maybe(p, "trusted", d.boolean),
          }));
          db.setProject(id, name, trusted);
          publishProjects(host);
          return null;
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });

const updatesIn = (p: d.Fields): SettingUpdate[] => {
  const one = (fields: d.Fields): SettingUpdate => {
    const path = d.required(fields, "path", d.string);
    if (!Object.hasOwn(fields, "value")) throw new d.Invalid("missing field `value`");
    return [path, fields["value"]];
  };
  return Object.hasOwn(p, "updates") ? d.required(p, "updates", d.array((update) => one(d.object(update)))) : [one(p)];
};

/** `settings.*`. */
export const settingMethods =
  (host: Host, needs: HostMethodsNeeds): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const { harnesses, settings } = host;
      if (method === "settings.get") return settings.value;
      if (method !== "settings.set") return yield* refuse("unsupported", `Unknown method ${method}.`);
      const updates = yield* read(params, updatesIn);
      if (updates.length === 0) return yield* refuse("bad_request", "settings.set requires at least one update");
      const asBad = (error: Failure) => refuse("bad_request", error.message);
      // Registered before it is saved, so a registration that fails leaves the switch as it was.
      const login = updates.findLast(([path]) => path === "start_on_login")?.[1];
      if (typeof login === "boolean" && login !== settings.current.start_on_login) yield* Effect.mapError(needs.autostart(login), asBad);
      const refused = settings.set(updates, true);
      if (refused !== null) return yield* asBad(refused);
      if (updates.some(([path]) => needs.peers.shares(path))) host.peers.schedulePush();
      if (updates.some(([path]) => path.startsWith("enabled_harnesses") || path.endsWith("_path"))) {
        harnesses.refresh();
        harnesses.refreshModels();
      }
      return null;
    });

/** `devices.*` and `push.*`: who is paired, and where a device's notices go. */
export const deviceMethods =
  (host: Host, needs: HostMethodsNeeds): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      const { auth, db, events, settings } = host;
      const { device } = client.identity;
      switch (method) {
        case "devices.list":
          return devicesOf(host, device);
        case "devices.pair": {
          const { access } = yield* read(d.isObject(params) ? params : {}, (p) => ({
            access: d.optional(p, "access", readAccess, "full"),
          }));
          if (access === "controlled" && needs.peers.access() === "controlled") {
            return yield* refuse("forbidden", "This computer is Controlled only.");
          }
          const { code, expiresAt } = yield* Effect.try({
            try: () => auth.openPairing(access),
            catch: (error) => (error instanceof RpcError ? error : refuse("failed", String(error))),
          });
          return { code, expiresAt, url: host.network.address() ?? `m4code://pair?host=${host.environmentId}&code=${code}` };
        }
        case "devices.revoke": {
          const id = yield* readId(params);
          const self = device === id;
          // Read before the row is gone: hostOfDevice needs it.
          const found = self ? null : (db.devices().find((listed) => listed.id === id) ?? null);
          const hostId = found === null ? null : db.hostOfDevice(id);
          db.revokeDevice(id);
          if (found !== null && found.clientId !== null && hostId === null) needs.peers.removeClient(found.clientId, found.name);
          events.publish({ type: "settings", settings: settings.value });
          return null;
        }
        case "push.subscribe":
        case "push.unsubscribe": {
          // The desktop's own window has none: it shows notices itself.
          if (device === null) return yield* refuse("unsupported", "Only a paired device subscribes to push notices.");
          if (method === "push.unsubscribe") {
            db.removePushSubscriptionOf(device, yield* read(params, (p) => d.required(p, "endpoint", d.string)));
            return null;
          }
          const sent = yield* read(params, (p) => ({
            endpoint: d.required(p, "endpoint", d.string),
            p256dh: d.required(p, "p256dh", d.string),
            auth: d.required(p, "auth", d.string),
            vapidPrivate: d.required(p, "vapidPrivate", d.string),
            vapidPublic: d.required(p, "vapidPublic", d.string),
          }));
          const subscription = parseSubscription(sent);
          if ("message" in subscription) return yield* refuse("bad_request", subscription.message);
          db.savePushSubscription(device, subscription);
          return null;
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });

/** `peers.*`: links to other desktops. */
export const peerMethods =
  (needs: HostMethodsNeeds): Area =>
  (client, method, params) =>
    Effect.gen(function* () {
      const { peers } = needs;
      switch (method) {
        case "peers.list":
          return peers.list();
        case "peers.link": {
          const { address, code, access } = yield* read(params, (p) => ({
            address: d.required(p, "address", d.string),
            code: d.required(p, "code", d.string),
            access: d.optional(p, "access", readAccess, "full"),
          }));
          return yield* peers.link(address, code, access);
        }
        case "peers.unlink":
          return yield* peers.unlink(yield* read(params, (p) => d.required(p, "hostId", d.string)));
        case "peers.setAccess": {
          const { hostId, access } = yield* read(params, (p) => ({
            hostId: d.required(p, "hostId", d.string),
            access: d.required(p, "access", readAccess),
          }));
          yield* peers.setAccess(hostId, access);
          return null;
        }
        case "peers.sync":
          yield* peers.sync;
          return peers.list();
        case "peers.invite":
          return yield* peers.invite(yield* read(params, (p) => d.required(p, "hostId", d.string)), client.identity.device === null);
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
