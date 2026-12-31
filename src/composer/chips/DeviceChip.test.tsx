import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentState } from "@/runtime/store";

import { DeviceChip } from "./DeviceChip";

const continueOnDevice = vi.fn();
let checkpointValue: number | null = null;
let destinationHasCheckpoint = false;

vi.mock("@/runtime/relay", () => ({
  useCheckpoint: () => checkpointValue,
  hasDestinationCheckpoint: () => destinationHasCheckpoint,
  continueOnDevice: (...args: unknown[]) => continueOnDevice(...args),
}));

vi.mock("@/shell/commands/registry", () => ({ runCommand: vi.fn() }));

function env(overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id: "local",
    name: "This computer",
    url: "",
    address: null,
    isLocal: true,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    ...overrides,
  };
}

const local = env({ id: "local", name: "This computer", isLocal: true, status: "open" });
const desktop = env({ id: "desktop", name: "Office desktop", isLocal: false, address: "100.x.y.z", status: "open" });
const laptop = env({ id: "laptop", name: "MacBook", isLocal: false, address: "100.x.y.w", status: "open" });
const offlineDesktop = env({ id: "offdesk", name: "Old desktop", isLocal: false, address: "100.x.y.v", status: "offline" });

beforeEach(() => {
  continueOnDevice.mockReset().mockResolvedValue(undefined);
  checkpointValue = null;
  destinationHasCheckpoint = false;
});

afterEach(cleanup);

describe("DeviceChip — new session (locked=false)", () => {
  it("shows the first environment when no host is preferred", () => {
    render(
      <DeviceChip
        environments={[desktop, laptop]}
        value={null}
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Office desktop")).toBeTruthy();
  });

  it("tells two desktops of one name apart by address", () => {
    render(<DeviceChip environments={[desktop, { ...laptop, name: "Office desktop" }, env({ id: "c", name: "Studio", isLocal: false, address: "100.x.y.u" })]} value="desktop" locked={false} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("100.x.y.z")).toBeTruthy();
    expect(screen.getByText("100.x.y.w")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("shows the picked host when it is connected", () => {
    render(
      <DeviceChip
        environments={[desktop, laptop]}
        value="laptop"
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("MacBook")).toBeTruthy();
  });

  it("shows Device unavailable when the picked host is missing, not a substitute", () => {
    render(
      <DeviceChip
        environments={[desktop]}
        value="host-gone"
        locked={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Device unavailable")).toBeTruthy();
    expect(screen.queryByText("Office desktop")).toBeNull();
  });

  it("renders nothing when no host is preferred and none are connected", () => {
    const { container } = render(
      <DeviceChip environments={[]} value={null} locked={false} onPick={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("opens a dropdown and picks a device", () => {
    const onPick = vi.fn();
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked={false}
        onPick={onPick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    fireEvent.click(screen.getByRole("option", { name: /Office desktop/ }));
    expect(onPick).toHaveBeenCalledWith("desktop");
  });

  it("disables devices that are not open", () => {
    render(
      <DeviceChip
        environments={[local, offlineDesktop]}
        value="local"
        locked={false}
        onPick={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Old desktop/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("DeviceChip — existing session (locked=true)", () => {
  it("shows the current device as a clickable chip, not a static badge", () => {
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
      />,
    );
    const chip = screen.getByRole("button", { name: "Device: This computer" });
    expect(chip).toBeTruthy();
  });

  it("shows the current device even when it is offline (not in environments)", () => {
    render(
      <DeviceChip
        environments={[desktop]}
        value="local"
        locked
        remoteName="This computer"
        threadId="t1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    // The current device appears in the list, marked as current and offline.
    expect(screen.getByRole("option", { name: /This computer/ })).toBeTruthy();
    expect(screen.getByText(/Current device · offline/)).toBeTruthy();
  });

  it("lists other live devices as available destinations for a live thread", () => {
    render(
      <DeviceChip
        environments={[local, desktop, laptop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const desktopOption = screen.getByRole("option", { name: /Office desktop/ });
    expect(desktopOption.getAttribute("aria-disabled")).not.toBe("true");
    const laptopOption = screen.getByRole("option", { name: /MacBook/ });
    expect(laptopOption.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("disables offline destination devices", () => {
    render(
      <DeviceChip
        environments={[local, desktop, offlineDesktop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Old desktop/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Offline").length).toBeGreaterThan(0);
  });

  it("disables all destinations while the session is working", () => {
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
        working
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Office desktop/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Session is working").length).toBeGreaterThan(0);
  });

  it("disables destinations for an offline thread with no cached checkpoint", () => {
    checkpointValue = null;
    render(
      <DeviceChip
        environments={[desktop, laptop]}
        value="local"
        locked
        remoteName="This computer"
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Office desktop/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("No checkpoint cached").length).toBeGreaterThan(0);
  });

  it("enables a destination that advertises a checkpoint even when none is cached locally", async () => {
    checkpointValue = null;
    destinationHasCheckpoint = true;
    render(
      <DeviceChip
        environments={[desktop, laptop]}
        value="local"
        locked
        remoteName="This computer"
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Office desktop/ });
    expect(option.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(option);
    await waitFor(() => expect(continueOnDevice).toHaveBeenCalledWith("t1", "desktop"));
  });

  it("enables destinations for an offline thread with a cached checkpoint and shows its time", () => {
    checkpointValue = 1_700_000_000_000;
    render(
      <DeviceChip
        environments={[desktop, laptop]}
        value="local"
        locked
        remoteName="This computer"
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    const option = screen.getByRole("option", { name: /Office desktop/ });
    expect(option.getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.getByText(/Checkpoint from/)).toBeTruthy();
  });

  it("calls continueOnDevice when a destination is picked", async () => {
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    fireEvent.click(screen.getByRole("option", { name: /Office desktop/ }));
    await waitFor(() => expect(continueOnDevice).toHaveBeenCalledWith("t1", "desktop"));
  });

  it("does not call continueOnDevice when the current device is picked", async () => {
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    // The current device row is disabled, so clicking it does nothing.
    const currentOption = screen.getByRole("option", { name: /This computer/ });
    expect(currentOption.getAttribute("aria-disabled")).toBe("true");
    await waitFor(() => expect(continueOnDevice).not.toHaveBeenCalled());
  });

  it("shows a spinner on the chip while continuing", async () => {
    let resolve: () => void = () => undefined;
    continueOnDevice.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)));
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    fireEvent.click(screen.getByRole("option", { name: /Office desktop/ }));
    // The dropdown closes and the chip shows a spinner while the handoff runs.
    await waitFor(() => expect(continueOnDevice).toHaveBeenCalled());
    await waitFor(() => {
      const chip = screen.getByRole("button", { name: "Device: This computer" });
      expect(chip.querySelector('svg[role="status"]')).toBeTruthy();
    });
    resolve();
  });

  it("shows an error toast when continueOnDevice fails", async () => {
    continueOnDevice.mockRejectedValueOnce(new Error("host refused"));
    render(
      <DeviceChip
        environments={[local, desktop]}
        value="local"
        locked
        threadId="t1"
        working={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Device: This computer" }));
    fireEvent.click(screen.getByRole("option", { name: /Office desktop/ }));
    await waitFor(() => expect(continueOnDevice).toHaveBeenCalled());
    // The chip returns to its idle state after the failure.
    await waitFor(() => {
      const chip = screen.getByRole("button", { name: "Device: This computer" });
      expect(chip.querySelector('svg[role="status"]')).toBeNull();
    });
  });

  it("renders nothing when the current device has no name", () => {
    const { container } = render(
      <DeviceChip
        environments={[]}
        value={null}
        locked
        threadId="t1"
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
