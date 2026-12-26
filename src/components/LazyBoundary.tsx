import { Component, Suspense, type ReactNode } from "react";

import { ChunkError, LazyFallback } from "@/lib/lazyPart";
import { lazyToast } from "@/runtime/lazyToast";

interface Props {
  fallback?: ReactNode;
  /** For a part something waits on, such as a dialog that answers a question. */
  onFail?: () => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** `Suspense` for a `lazyPart`: a chunk that did not arrive costs that part alone, never the app around it. */
export class LazyBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error): void {
    if (!(error instanceof ChunkError)) return;
    console.error(error.message, error.cause);
    this.props.onFail?.();
    // A browser remembers a failed import for as long as the page lives, so only a new page can ask again.
    lazyToast.error("Couldn't load", { action: { label: "Reload", onClick: () => location.reload() } });
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null)
      return (
        <LazyFallback.Provider value={this.props.fallback ?? null}>
          <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>
        </LazyFallback.Provider>
      );
    if (!(error instanceof ChunkError)) throw error;
    return null;
  }
}
