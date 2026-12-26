import { lazy, useState, type ComponentType } from "react";

/** A chunk that did not arrive, as opposed to a part that broke, which is the app's error screen to report. */
export class ChunkError extends Error {}

/**
 * `React.lazy` for a part of the app. `load()` fetches it ahead of its first render, and a part already fetched renders
 * at once: `lazy` alone suspends on its first render however long ago the chunk arrived.
 */
export function lazyPart<P extends object>(fetch: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const load = () =>
    (pending ??= fetch().then(
      (component) => (loaded = component),
      (cause: unknown) => {
        pending = undefined;
        throw new ChunkError("A part of the app did not load.", { cause });
      },
    ));
  const Deferred = lazy(() => load().then((component) => ({ default: component }))) as unknown as ComponentType<P>;
  function Part(props: P) {
    // Chosen once per mount: changing the component under a mounted part would remount it.
    const [Chosen] = useState(() => loaded ?? Deferred);
    return <Chosen {...props} />;
  }
  return Object.assign(Part, { load });
}
