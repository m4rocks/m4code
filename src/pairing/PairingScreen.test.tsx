import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PairingScreen } from "./PairingScreen";

const URL = "ws://127.0.0.1:8734/ws";

function connectButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement;
}

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PairingScreen", () => {
  it("posts the code and the device name to the host", async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { token: "abc" }));
    vi.stubGlobal("fetch", fetchMock);
    const onPaired = vi.fn();

    render(<PairingScreen url={URL} onPaired={onPaired} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123 456" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("Device name"), { target: { value: "Desk phone" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(onPaired).toHaveBeenCalled();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8734/pair",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "123456", name: "Desk phone" }),
      }),
    );
  });

  it("pairs straight away when opened from a scanned pairing link", async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { token: "abc", hostName: "viglen" }));
    vi.stubGlobal("fetch", fetchMock);
    history.replaceState(null, "", "/?host=viglen.tail.ts.net%3A8734&code=123456");
    const onPaired = vi.fn();

    render(<PairingScreen onPaired={onPaired} />);
    // Named the way the rest of the app names it, not by its full address.
    expect(screen.getByText("Connecting to viglen")).toBeTruthy();

    await waitFor(() => {
      expect(onPaired).toHaveBeenCalledWith(
        expect.objectContaining({ name: "viglen", url: "wss://viglen.tail.ts.net:8734/ws", token: "abc" }),
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://viglen.tail.ts.net:8734/pair");
    expect(location.search).toBe("");
  });

  it("shows the host's reason in plain words when the code is refused", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(403, { error: "Wrong code. 4 attempts left." })));
    const onPaired = vi.fn();

    render(<PairingScreen url={URL} onPaired={onPaired} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Wrong code. 4 attempts left.");
    expect(onPaired).not.toHaveBeenCalled();
  });

  it("shows what to check next when the host cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const onPaired = vi.fn();

    render(<PairingScreen url="ws://100.64.0.5:8734/ws" onPaired={onPaired} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cannot reach the host.");
    expect(alert.textContent).toContain("Tailscale is connected on both devices");
    expect(onPaired).not.toHaveBeenCalled();
  });

  it("says to update m4code when the host speaks another protocol", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(426, {})));

    render(<PairingScreen url={URL} onPaired={() => undefined} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Update m4code on this device or the host.");
  });

  it("explains how to enable Tailscale HTTPS when the page blocks a plain http:// host", () => {
    // An HTTPS page, which a plain ws:// host on the tailnet cannot be reached from.
    vi.stubGlobal("location", { protocol: "https:", href: "https://code.m4.rocks/" });

    render(<PairingScreen url="ws://100.64.0.5:8734/ws" onPaired={() => undefined} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });

    expect(screen.getByText(/enable Tailscale HTTPS in m4code under Settings → Devices → Remote access/)).toBeTruthy();
    expect(connectButton().disabled).toBe(true);
  });

  it("keeps the button shut until six digits are typed", () => {
    render(<PairingScreen url={URL} onPaired={() => undefined} />);
    expect(connectButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "12345" } });
    expect(connectButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    expect(connectButton().disabled).toBe(false);
  });

  it("points at Add a device rather than the old pairing wording", () => {
    render(<PairingScreen url={URL} onPaired={() => undefined} />);
    expect(screen.getByText(/Open Settings → Devices → Add a device and point your camera at the QR code\./)).toBeTruthy();
    expect(screen.queryByText(/Pair a\s+device/)).toBeNull();
    expect(screen.queryByText(/Link a\s+desktop/)).toBeNull();
  });
});
