import type { Harness } from "@/protocol/Harness";

import { useAppStore, type AppState } from "./store";

/**
 * What a model is called ("Opus 5.6"), from what its session's own computer lists, then from what the running agent
 * offers, which also names the models left out in Settings. The id is what is left for one nobody lists any more.
 */
export function modelName(state: Pick<AppState, "threadHosts" | "environments" | "harnesses" | "details">, threadId: string | null, harness: Harness, model: string | null): string | null {
  if (model === null || model === "") return null;
  const hostId = threadId === null ? undefined : state.threadHosts[threadId];
  const harnesses = (hostId === undefined ? undefined : state.environments[hostId]?.harnesses) ?? state.harnesses;
  const offered = threadId === null ? undefined : state.details[threadId]?.state?.config.find((option) => option.category === "model");
  return (
    harnesses.find((info) => info.harness === harness)?.models.find((known) => known.id === model)?.name ??
    offered?.choices.find(([id]) => id === model)?.[1] ??
    model
  );
}

export function useModelName(threadId: string | null, harness: Harness, model: string | null): string | null {
  return useAppStore((state) => modelName(state, threadId, harness, model));
}
