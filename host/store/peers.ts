/** Linked desktops. */
import { type Base, text } from "./connection.ts";
import { attempt, array, isObject, parseJson, string } from "./decode.ts";

/** A linked peer host stored in the `peers` table. */
export interface StoredPeer {
  readonly hostId: string;
  readonly hostName: string;
  readonly address: string;
  readonly token: string;
  readonly returnDeviceId: string | null;
  readonly lastReachedAt: number | null;
  readonly lastError: string | null;
}

export const withPeers = <T extends Base>(Parent: T) =>
  class extends Parent {
    peers(): StoredPeer[] {
      return this.rows("SELECT host_id, addresses, descriptor, token FROM peers WHERE token != '' ORDER BY host_id").flatMap(
        (row) => {
          const address = attempt(array(string), parseJson(row["addresses"]))?.[0];
          if (address === undefined) return [];
          const hostId = text(row["host_id"]);
          const parsed = parseJson(row["descriptor"]);
          const meta = isObject(parsed) ? parsed : {};
          const word = (key: string) => (typeof meta[key] === "string" ? meta[key] : null);
          const reached = meta["lastReachedAt"];
          return [
            {
              hostId,
              hostName: word("hostName") ?? hostId,
              address,
              token: text(row["token"]),
              returnDeviceId: word("returnDeviceId"),
              lastReachedAt: typeof reached === "number" && Number.isInteger(reached) ? reached : null,
              lastError: word("lastError"),
            },
          ];
        },
      );
    }

    peer(hostId: string): StoredPeer | null {
      return this.peers().find((peer) => peer.hostId === hostId) ?? null;
    }

    upsertPeer(peer: StoredPeer): void {
      const descriptor = {
        hostName: peer.hostName,
        returnDeviceId: peer.returnDeviceId,
        lastReachedAt: peer.lastReachedAt,
        lastError: peer.lastError,
      };
      this.write(
        `INSERT INTO peers (host_id, addresses, descriptor, token) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(host_id) DO UPDATE SET addresses = excluded.addresses, descriptor = excluded.descriptor, token = excluded.token`,
        peer.hostId,
        JSON.stringify([peer.address]),
        JSON.stringify(descriptor),
        peer.token,
      );
    }

    /** An in-flight sync must never recreate a removed link or overwrite a replacement. */
    updatePeerStatus(peer: StoredPeer, advertisedAddress: string | null): boolean {
      return (
        this.write(
          `UPDATE peers SET addresses = json_array(coalesce(?8, ?6)), descriptor = json_set(descriptor, '$.hostName', ?1, '$.lastReachedAt', ?2, '$.lastError', ?3)
           WHERE host_id = ?4 AND token = ?5 AND json_extract(addresses, '$[0]') = ?6
           AND json_extract(descriptor, '$.returnDeviceId') IS ?7`,
          peer.hostName,
          // A number binds as a float, which `json_set` would write as `7.0`.
          peer.lastReachedAt === null ? null : BigInt(peer.lastReachedAt),
          peer.lastError,
          peer.hostId,
          peer.token,
          peer.address,
          peer.returnDeviceId,
          advertisedAddress,
        ) === 1
      );
    }

    moveReturnDevice(old: string, next: string): void {
      this.write(
        `UPDATE peers SET descriptor = json_set(descriptor, '$.returnDeviceId', ?2)
         WHERE json_extract(descriptor, '$.returnDeviceId') = ?1`,
        old,
        next,
      );
    }

    removePeer(hostId: string): StoredPeer | null {
      const existing = this.peer(hostId);
      this.write("DELETE FROM peers WHERE host_id = ?1", hostId);
      return existing;
    }
  };
