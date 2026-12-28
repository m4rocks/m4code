/** Paired devices, and where each hears notices while it is closed. */
import type { ClientKind } from "@/protocol/ClientKind";
import type { Device } from "@/protocol/Device";

import { type Base, number, numberOrNull, text, textOrNull } from "./connection.ts";
import { attempt } from "./decode.ts";
import { nowMs } from "./store.ts";
import { clientKind } from "./wire.ts";

/** Bumped by every revoke. An open socket trusts the token it checked until this moves. */
let epoch = 0;

/** How many revokes this process has seen: a token checked at one epoch is still good until it changes. */
export const devicesEpoch = (): number => epoch;

/** A browser's push subscription, with the keys to encrypt for it and to sign for its push service. */
export interface PushSubscription {
  readonly endpoint: string;
  readonly p256dh: Uint8Array;
  readonly auth: Uint8Array;
  readonly vapidPrivate: Uint8Array;
  readonly vapidPublic: Uint8Array;
}

export const withDevices = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** `peer` is the linked desktop whose request made its pairing code, when one did. */
    addDevice(id: string, name: string, tokenHash: string, scopes: readonly string[], peer: string | null): void {
      this.write(
        "INSERT INTO devices (id, name, token_hash, scopes, paired_at, peer_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        id,
        name,
        tokenHash,
        scopes.join(","),
        nowMs(),
        peer,
      );
    }

    /** The devices called `name` that are `peer`'s, or that nothing says are another desktop's. */
    devicesOfPeer(name: string, peer: string): string[] {
      return this.rows("SELECT id FROM devices WHERE name = ?1 AND (peer_id IS NULL OR peer_id = ?2)", name, peer).map((row) =>
        text(row["id"]),
      );
    }

    /** Says which computer's own calls a device carries. */
    setDeviceHost(id: string, host: string): void {
      this.write("UPDATE devices SET host_id = ?2 WHERE id = ?1", id, host);
    }

    /** The computer whose own calls a device carries, or null for a phone, a browser or a window. */
    hostOfDevice(id: string): string | null {
      return textOrNull(this.row("SELECT host_id FROM devices WHERE id = ?1", id)?.["host_id"] ?? null);
    }

    /** The hashes of the tokens that carry computers' own calls. */
    hostTokenHashes(): string[] {
      return this.rows("SELECT token_hash FROM devices WHERE host_id IS NOT NULL").map((row) => text(row["token_hash"]));
    }

    /** Revokes what a computer was given up to `until`: the token of its own calls and those of its windows. */
    revokeHostDevices(host: string, until: number): void {
      for (const row of this.rows("SELECT id FROM devices WHERE (host_id = ?1 OR peer_id = ?1) AND paired_at <= ?2", host, until))
        this.revokeDevice(text(row["id"]));
    }

    /** Revokes every pairing a client made up to `until`. */
    revokeClientDevices(client: string, until: number): void {
      for (const row of this.rows("SELECT id FROM devices WHERE client_id = ?1 AND paired_at <= ?2", client, until))
        this.revokeDevice(text(row["id"]));
    }

    /** The device and its scopes for a token hash, marking the device seen. */
    deviceFor(tokenHash: string): [id: string, scopes: string[]] | null {
      const row = this.row("SELECT id, scopes FROM devices WHERE token_hash = ?1", tokenHash);
      if (row === null) return null;
      const id = text(row["id"]);
      this.write("UPDATE devices SET last_seen_at = ?2 WHERE id = ?1", id, nowMs());
      return [id, text(row["scopes"]).split(",").filter((scope) => scope !== "")];
    }

    /** Paired devices; `current` is false here, since only the caller knows which device it is. */
    devices(): Device[] {
      return this.rows("SELECT id, name, scopes, paired_at, last_seen_at, client_kind, client_id FROM devices ORDER BY paired_at").map(
        (row) => ({
          id: text(row["id"]),
          name: text(row["name"]),
          scopes: text(row["scopes"]).split(","),
          pairedAt: number(row["paired_at"]),
          lastSeenAt: numberOrNull(row["last_seen_at"]),
          current: false,
          online: false,
          clientKind: attempt(clientKind, row["client_kind"]),
          clientId: textOrNull(row["client_id"]),
          peerLink: false,
        }),
      );
    }

    /** What a device said it is in its last `host.hello`. */
    setDeviceClient(id: string, kind: ClientKind | null, clientId: string | null): void {
      this.write(
        "UPDATE devices SET client_kind = COALESCE(?2, client_kind), client_id = COALESCE(?3, client_id) WHERE id = ?1",
        id,
        kind,
        clientId,
      );
    }

    revokeDevice(id: string): void {
      // A revoked phone hears nothing more, not even while it is closed.
      this.write("DELETE FROM push_subscriptions WHERE device_id = ?1", id);
      // After the row is gone, so a check that sees the new epoch also sees the revoke. Nothing removed, nothing for an
      // open socket to check again.
      if (this.write("DELETE FROM devices WHERE id = ?1", id) > 0) epoch++;
    }

    /**
     * Keeps where a device hears notices. A paired browser has one subscription, so a new one replaces the device's
     * last; and an endpoint already kept for another device stays that device's, so nobody takes over someone else's
     * notices.
     */
    savePushSubscription(deviceId: string, subscription: PushSubscription): void {
      const { endpoint, p256dh, auth, vapidPrivate, vapidPublic } = subscription;
      this.write("DELETE FROM push_subscriptions WHERE device_id = ?1 AND endpoint != ?2", deviceId, endpoint);
      this.write(
        `INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, vapid_private, vapid_public, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
         vapid_private = excluded.vapid_private, vapid_public = excluded.vapid_public
         WHERE push_subscriptions.device_id = excluded.device_id`,
        endpoint,
        deviceId,
        p256dh,
        auth,
        vapidPrivate,
        vapidPublic,
        nowMs(),
      );
    }

    /** Forgets a subscription, only if it is that device's. */
    removePushSubscriptionOf(deviceId: string, endpoint: string): void {
      this.write("DELETE FROM push_subscriptions WHERE endpoint = ?1 AND device_id = ?2", endpoint, deviceId);
    }

    removePushSubscription(endpoint: string): void {
      this.write("DELETE FROM push_subscriptions WHERE endpoint = ?1", endpoint);
    }

    pushSubscriptions(): PushSubscription[] {
      return this.rows("SELECT endpoint, p256dh, auth, vapid_private, vapid_public FROM push_subscriptions").map((row) => ({
        endpoint: text(row["endpoint"]),
        p256dh: row["p256dh"] as Uint8Array,
        auth: row["auth"] as Uint8Array,
        vapidPrivate: row["vapid_private"] as Uint8Array,
        vapidPublic: row["vapid_public"] as Uint8Array,
      }));
    }
  };
