import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentState } from "@/runtime/store";

import { DeviceChip } from "./DeviceChip";

function env(id: string, name: string, overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id, name, url: "", address: null, isLocal: false, status: "open", welcome: null,
    projects: [], threads: {}, harnesses: [], usage: [], settings: null, peers: [], ...overrides,
  };
}

afterEach(cleanup);

describe("DeviceChip", () => {
  it("shows the first environment when no host is preferred", () => {
    render(
      <DeviceChip
        environments={[env("host-1", "Desktop"), env("host-2", "Laptop")]}
        value={null}
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Desktop")).toBeTruthy();
  });

  it("shows the picked host when it is connected", () => {
    render(
      <DeviceChip
        environments={[env("host-1", "Desktop"), env("host-2", "Laptop")]}
        value="host-2"
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Laptop")).toBeTruthy();
  });

  it("shows Device unavailable when the picked host is missing, not a substitute", () => {
    render(
      <DeviceChip
        environments={[env("host-1", "Desktop")]}
        value="host-gone"
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Device unavailable")).toBeTruthy();
    expect(screen.queryByText("Desktop")).toBeNull();
  });

  it("renders nothing when no host is preferred and none are connected", () => {
    const { container } = render(
      <DeviceChip environments={[]} value={null} locked={false} onPick={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });
});
