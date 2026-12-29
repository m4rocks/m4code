import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ConnectionStatus } from "@/runtime/rpc";
import { useHosts } from "@/runtime/hosts";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { offerInstall } from "./installHint";

/** The offer on a phone that has never seen it, with iOS standing in for the install prompt event. */

const toast = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/pwa", () => ({ isInstalledApp: () => false, isIos: () => true }));

function connect(status: ConnectionStatus): void {
  useAppStore.setState({ environments: { h: { id: "h", status } as EnvironmentState } });
}

function pair(): void {
  useHosts.setState({ hosts: [{ id: "h", name: "desktop", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  toast.mockClear();
  useAppStore.setState({ environments: {} });
  useHosts.setState({ hosts: [] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(pointer: coarse)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("offers once a host is connected", () => {
  pair();
  connect("open");
  offerInstall();
  vi.advanceTimersByTime(4000);
  expect(toast).toHaveBeenCalledWith("Add m4code to your Home Screen", expect.anything());
});

it("shows the iOS hint for 8 seconds with a one-tap Dismiss, so it never sits over the top banners", () => {
  pair();
  connect("open");
  offerInstall();
  vi.advanceTimersByTime(4000);
  expect(toast).toHaveBeenCalledWith("Add m4code to your Home Screen", {
    description: "Tap Share, then Add to Home Screen, for a full-screen app with notifications.",
    duration: 8_000,
    closeButton: true,
    action: { label: "Dismiss", onClick: expect.any(Function) },
  });
});

it("waits for a host to connect before offering", () => {
  pair();
  offerInstall();
  vi.advanceTimersByTime(10_000);
  expect(toast).not.toHaveBeenCalled();
  connect("open");
  vi.advanceTimersByTime(4000);
  expect(toast).toHaveBeenCalledTimes(1);
});

it("waits out the pairing screen, which owns the first run on the web", () => {
  // A host connected but no desktop saved: the pairing screen is up, so no offer yet.
  connect("open");
  offerInstall();
  vi.advanceTimersByTime(10_000);
  expect(toast).not.toHaveBeenCalled();
  pair();
  vi.advanceTimersByTime(4000);
  expect(toast).toHaveBeenCalledTimes(1);
});

it("cancels an offer still waiting when cleaned up", () => {
  pair();
  const cancel = offerInstall();
  cancel();
  connect("open");
  vi.advanceTimersByTime(10_000);
  expect(toast).not.toHaveBeenCalled();
});

it("never offers twice", () => {
  pair();
  connect("open");
  localStorage.setItem("m4code.installHint", "earlier");
  offerInstall();
  vi.advanceTimersByTime(10_000);
  expect(toast).not.toHaveBeenCalled();
});
