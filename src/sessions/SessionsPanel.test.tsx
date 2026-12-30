import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { startNewSession } from "@/sessions/newSession";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { SessionsPanel } from "./SessionsPanel";

vi.mock("@/sessions/newSession", () => ({ startNewSession: vi.fn() }));
vi.mock("@/sessions/SessionList", () => ({ SessionList: () => <div data-testid="session-list" /> }));
vi.mock("@/sessions/UsageFooter", () => ({ UsageButton: () => null, UsageFooter: () => null }));
vi.mock("@/shell/UpdateIndicator", () => ({ UpdateIndicator: () => null }));
vi.mock("@/shell/commands/registry", () => ({ runCommand: vi.fn() }));

function env(patch: Partial<EnvironmentState> & Pick<EnvironmentState, "id" | "name">): EnvironmentState {
  return {
    url: "",
    address: null,
    isLocal: false,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    lastError: null,
    ...patch,
  };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  vi.mocked(startNewSession).mockReset();
  useAppStore.setState({ environments: {}, threads: {}, status: "open" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SessionsPanel new session button", () => {
  it("starts a new session in one tap when there is at most one host", () => {
    useAppStore.setState({ environments: { a: env({ id: "a", name: "Alpha" }) } });
    const onOpenSession = vi.fn();
    render(<SessionsPanel onOpenSession={onOpenSession} />);

    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(startNewSession).toHaveBeenCalledTimes(1);
    expect(startNewSession).toHaveBeenCalledWith(null);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("New session on…")).toBeNull();
  });

  it("keeps the one tap when no host is connected at all", () => {
    render(<SessionsPanel onOpenSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(startNewSession).toHaveBeenCalledWith(null);
    expect(screen.queryByText("New session on…")).toBeNull();
  });

  it("opens a host picker with two or more hosts and starts the session on the picked host", async () => {
    useAppStore.setState({
      environments: {
        a: env({ id: "a", name: "Alpha", isLocal: true }),
        b: env({ id: "b", name: "Beta", status: "offline", lastError: "Cannot reach this computer." }),
      },
    });
    const onOpenSession = vi.fn();
    render(<SessionsPanel onOpenSession={onOpenSession} />);

    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    // Both hosts are listed, connected and offline alike, each with its status.
    expect(await screen.findByText("New session on…")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Offline")).toBeTruthy();
    expect(startNewSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Beta"));
    expect(startNewSession).toHaveBeenCalledTimes(1);
    expect(startNewSession).toHaveBeenCalledWith(null, "b");
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });
});

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";
const originalUserAgent = navigator.userAgent;

function onPlatform(userAgent: string): void {
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
}

function fakePlatform(kind: Platform["kind"], platformName: Platform["platformName"]): Platform {
  return {
    kind,
    platformName,
    connection: () => Promise.resolve({ url: "ws://host", token: null }),
    openExternal: () => Promise.resolve(),
    revealFolder: null,
    notify: () => Promise.resolve(),
    pickFolder: null,
    window: null,
  };
}

describe("SessionsPanel new session shortcut hint", () => {
  afterEach(() => {
    onPlatform(originalUserAgent);
  });

  it("shows the desktop chord on the sidebar button in the desktop window", () => {
    onPlatform(LINUX);
    render(
      <PlatformProvider platform={fakePlatform("desktop", "windows")}>
        <SessionsPanel />
      </PlatformProvider>,
    );
    expect(within(screen.getByRole("button", { name: "New session" })).getByText("Ctrl+T")).toBeTruthy();
    cleanup();

    onPlatform(MAC);
    render(
      <PlatformProvider platform={fakePlatform("desktop", "macos")}>
        <SessionsPanel />
      </PlatformProvider>,
    );
    expect(within(screen.getByRole("button", { name: "New session" })).getByText("⌘T")).toBeTruthy();
  });

  it("shows the app chord on the sidebar button in a browser tab", () => {
    onPlatform(LINUX);
    render(
      <PlatformProvider platform={fakePlatform("browser", "web")}>
        <SessionsPanel />
      </PlatformProvider>,
    );
    expect(within(screen.getByRole("button", { name: "New session" })).getByText("Ctrl+Alt+N")).toBeTruthy();
    cleanup();

    onPlatform(MAC);
    render(
      <PlatformProvider platform={fakePlatform("browser", "web")}>
        <SessionsPanel />
      </PlatformProvider>,
    );
    expect(within(screen.getByRole("button", { name: "New session" })).getByText("⌘⌥N")).toBeTruthy();
  });
});
