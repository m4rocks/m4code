import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Keeps a broken panel from blanking the window: the shell stays, the message and a reload come up instead. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("the app shell failed", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex h-full items-center justify-center bg-window p-6">
        <div className="flex max-w-md flex-col items-start gap-3 p-5">
          <h1 className="text-base font-medium tracking-tight text-foreground">Something broke</h1>
          <p className="text-sm text-muted-foreground">{error.message}</p>
          {error.stack && (
            <pre className="max-h-48 w-full overflow-auto rounded-md bg-inset p-2 font-mono text-[12.5px] text-subtle-foreground">
              {error.stack}
            </pre>
          )}
          <button
            type="button"
            onClick={() => location.reload()}
            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-md bg-secondary px-3 text-sm font-medium text-secondary-foreground transition-colors hover:bg-secondary/80"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
