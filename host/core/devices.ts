import type { Device } from "@/protocol/Device";

import type { Host } from "../host.ts";

/** The paired devices, with who is here now. `current` is the device that asks. */
export function devicesOf(host: Host, current: string | null): Device[] {
  const online = host.presence.onlineDevices();
  const links = new Set(host.db.peers().map((peer) => peer.returnDeviceId));
  return host.db.devices().map((device) => ({
    ...device,
    current: device.id === current,
    online: online.has(device.id),
    peerLink: links.has(device.id),
  }));
}
