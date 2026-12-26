import { createContext, useContext, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

/** A chunk that did not arrive, as opposed to a part that broke, which is the app's error screen to report. */
export class ChunkError extends Error {}

/** The fallback of the nearest `LazyBoundary`, shown while a `lazyPart` inside it arrives. */
export const LazyFallback = createContext<ReactNode>(null);

interface PartState<P> {
  component: ComponentType<P> | null;
  error: ChunkError | null;
}

/**
 * A part of the app loaded on demand. `load()` fetches it ahead of its first render; a part already fetched renders
 * at once. Unlike `React.lazy`, a first open does not suspend through `Suspense`, whose fallback throttles showing the
 * content for 300ms after the fallback appeared.
 */
export function lazyPart<P extends object>(fetch: () => Promise<ComponentType<P>>) {
  let state: PartState<P> = { component: null, error: null };
  let pending: Promise<ComponentType<P>> | undefined;
  const listeners = new Set<() => void>();
  const put = (next: PartState<P>) => {
    state = next;
    for (const notify of listeners) notify();
  };
  const load = () =>
    (pending ??= fetch().then(
      (component) => {
        put({ component, error: null });
        return component;
      },
      (cause: unknown) => {
        pending = undefined;
        const chunkError = new ChunkError("A part of the app did not load.", { cause });
        // A failure nobody is showing yet is retried when the part is opened; one on screen reports itself.
        if (listeners.size > 0) put({ component: null, error: chunkError });
        throw chunkError;
      },
    ));
  const subscribe = (onChange: () => void) => {
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  };
  const snapshot = () => state;
  function Part(props: P) {
    const current = useSyncExternalStore(subscribe, snapshot);
    const fallback = useContext(LazyFallback);
    useEffect(() => {
      if (current.component === null && current.error === null) void load().catch(() => undefined);
    }, [current.component, current.error]);
    if (current.component !== null) {
      const Chosen = current.component;
      return <Chosen {...props} />;
    }
    if (current.error !== null) throw current.error;
    return <>{fallback}</>;
  }
  return Object.assign(Part, { load });
}
