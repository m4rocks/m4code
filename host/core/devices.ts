import type { Device } from "@/protocol/Device";

import type { Host } from "../host.ts";

/** The paired devices, with who is here now. `current` is the device that asks. */
export function devicesOf(host: Host, current: string | null): Device[] {
  const online = host.presence.onlineDevices();
  const links = new Set(host.db.peers().flatMap((peer) => (peer.returnDeviceId === null ? [] : [peer.returnDeviceId])));
  return host.db.devices().map((device) => ({
    ...device,
    current: device.id === current,
    online: online.has(device.id),
    // A computer whose own calls carry a token counts even when no peer row points back at it.
    peerLink: links.has(device.id) || host.db.hostOfDevice(device.id) !== null,
  }));
}
