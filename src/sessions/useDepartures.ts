import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { without } from "@/lib/utils";

import { sendOff } from "./sendOff";
import { departures, type Departure, type SessionThread } from "./sessionList.logic";
import { clockNow } from "./useClock";

/**
 * The sessions as the list draws them: one that was just closed or snoozed, here or on another device, keeps its place
 * until its send-off has played, so every way out of the list looks the same.
 */
export function useDepartures(threads: Readonly<Record<string, SessionThread>>, _now: number): SessionThread[] {
  const [leaving, setLeaving] = useState<Record<string, Departure>>({});
  const [seen, setSeen] = useState(threads);
  if (seen !== threads) {
    setSeen(threads);
    const left = departures(seen, threads, clockNow());
    if (left.length > 0) {
      setLeaving((current) => ({
        ...current,
        ...Object.fromEntries(left.map((departure) => [departure.thread.id, departure])),
      }));
    }
  }

  const playing = useRef(new Set<string>());
  useLayoutEffect(() => {
    for (const [id, { shelf }] of Object.entries(leaving)) {
      if (playing.current.has(id)) continue;
      playing.current.add(id);
      sendOff(id, shelf, () => {
        playing.current.delete(id);
        setLeaving((current) => without(current, id));
      });
    }
  }, [leaving]);

  return useMemo(() => Object.values(threads).map((thread) => leaving[thread.id]?.thread ?? thread), [threads, leaving]);
}
