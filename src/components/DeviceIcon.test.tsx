import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import type { MachineKind } from "@/protocol/MachineKind";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { ClientIcon, DeviceIcon } from "./DeviceIcon";

afterEach(() => {
  cleanup();
  useAppStore.setState({ environments: {} });
});

const drawn = (element: React.ReactElement) => render(element).container.querySelector("svg")!.getAttribute("class");
const host = (id: string, machine: MachineKind | null, capabilities: string[] = []) => ({ id, peers: [], welcome: { host: { machine, capabilities } } }) as unknown as EnvironmentState;

it("shows what a computer says it is, whatever its name, and goes by the name only when it says nothing", () => {
  useAppStore.setState({ environments: { a: host("a", "laptop"), b: host("b", "desktop"), c: host("c", null) } });
  expect(drawn(<DeviceIcon hostId="a" name="Tower" />)).toContain("lucide-laptop");
  expect(drawn(<DeviceIcon hostId="b" name="Old laptop" />)).toContain("lucide-monitor");
  expect(drawn(<DeviceIcon hostId="c" name="Ana's MacBook Pro" />)).toContain("lucide-laptop");
  expect(drawn(<DeviceIcon hostId="c" name="studio" />)).toContain("lucide-monitor");
});

it("shows a server for a host without a window, on its own word or a linked computer's", () => {
  const passed = { ...host("b", "laptop"), peers: [{ hostId: "away", machine: "server" }] } as unknown as EnvironmentState;
  useAppStore.setState({ environments: { a: host("a", "desktop", ["headless"]), b: passed } });
  expect(drawn(<DeviceIcon hostId="a" name="satellite" />)).toContain("lucide-server");
  expect(drawn(<DeviceIcon hostId="away" name="satellite" />)).toContain("lucide-server");
  expect(drawn(<DeviceIcon hostId="b" name="satellite" />)).toContain("lucide-laptop");
});

it("shows a phone for a mobile client", () => {
  expect(drawn(<ClientIcon kind="mobile" />)).toContain("lucide-smartphone");
});
