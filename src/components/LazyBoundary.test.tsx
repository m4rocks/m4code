import { act, cleanup, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { lazyPart } from "@/lib/lazyPart";

import { LazyBoundary } from "./LazyBoundary";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/lazyToast", () => ({ lazyToast: { error: toast } }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const missing = () => lazyPart<object>(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));

class Outer extends Component<{ children: ReactNode }, { message: string | null }> {
  override state = { message: null as string | null };
  static getDerivedStateFromError(error: Error) {
    return { message: error.message };
  }
  override render() {
    return this.state.message ?? this.props.children;
  }
}

describe("a part of the app", () => {
  it("leaves what is around it in place, with a notice, when its chunk fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const Missing = missing();
    render(<>kept<LazyBoundary><Missing /></LazyBoundary></>);
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    expect(screen.getByText("kept")).toBeTruthy();
  });

  it("leaves a part that broke to the app's error screen", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const Crashes = (): ReactNode => {
      throw new Error("a render bug");
    };
    render(<Outer><LazyBoundary><Crashes /></LazyBoundary></Outer>);
    expect(screen.getByText("a render bug")).toBeTruthy();
  });

  it("shows its fallback until the part arrives", async () => {
    let resolve: ((component: () => ReactNode) => void) | undefined;
    const Waiting = lazyPart<object>(() => new Promise((done) => (resolve = done)));
    render(<LazyBoundary fallback="waiting"><Waiting /></LazyBoundary>);
    expect(screen.getByText("waiting")).toBeTruthy();
    await act(async () => resolve?.(() => <>ready</>));
    expect(await screen.findByText("ready")).toBeTruthy();
    expect(screen.queryByText("waiting")).toBeNull();
  });

  it("renders without its fallback once it was fetched ahead", async () => {
    const Ready = lazyPart<object>(async () => () => <>ready</>);
    await Ready.load();
    render(<LazyBoundary fallback="waiting"><Ready /></LazyBoundary>);
    expect(screen.getByText("ready")).toBeTruthy();
    expect(screen.queryByText("waiting")).toBeNull();
  });
});
