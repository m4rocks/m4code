import { useEffect, useState } from "react";

import type { Platform } from "@/platform";

import { isUnpaired } from "./pairing";

/** How often a refused browser asks again, so opening pairing on the host needs no reload here. */
const PROBE_EVERY = 4_000;

/**
 * True while this browser holds no device and the host is refusing its socket. The desktop window pairs through
 * Tauri and never sees this; a browser that cannot reach the host at all is a connection problem, not a pairing.
 */
export function useUnpaired(platform: Platform | null, url: string | null): boolean {
  const [unpaired, setUnpaired] = useState(false);

  useEffect(() => {
    // Nothing to probe: the desktop window gets a token from Tauri, and a browser has not resolved its address yet.
    if (platform === null || url === null || platform.kind === "desktop") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const probe = async () => {
      const { token } = await platform.connection();
      const refused = await isUnpaired(url, token);
      if (stopped) return;
      setUnpaired(refused);
      if (refused) timer = setTimeout(() => void probe(), PROBE_EVERY);
    };
    void probe();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [platform, url]);

  return unpaired;
}
