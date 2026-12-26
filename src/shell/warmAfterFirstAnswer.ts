import type { AppState } from "@/runtime/store";

type Environments = Pick<AppState, "environments">;

type AnswerStore = {
  getState: () => Environments;
  subscribe: (listener: (state: Environments) => void) => () => void;
};

function answered(state: Environments): boolean {
  return Object.values(state.environments).some((env) => env.welcome !== null);
}

/**
 * Calls `start` once any host has answered (`welcome` on an environment). The wait lives here, in the shell, so
 * `lib/warm.ts` stays free of runtime imports.
 */
export function warmAfterFirstAnswer(store: AnswerStore, start: () => void): () => void {
  if (answered(store.getState())) {
    start();
    return () => {};
  }
  let stop = () => {};
  stop = store.subscribe((state) => {
    if (!answered(state)) return;
    stop();
    start();
  });
  return stop;
}
