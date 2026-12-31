import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import type { Device } from "@/protocol/Device";
import type { PeerSummary } from "@/protocol/PeerSummary";
import { api } from "@/runtime/api";
import { useHosts } from "@/runtime/hosts";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { DevicesSection } from "./DevicesSection";

const mocks = vi.hoisted(() => ({
  accessMap: {} as Record<string, "full" | "controlled">,
  conflicts: [] as { firstId: string; secondId: string }[],
  fullHost: vi.fn<(exceptId?: string) => string | null>(() => "anchor"),
  unjoined: vi.fn<() => { anchorId: string; hostId: string }[]>(() => []),
  joinNetwork: vi.fn<(hostId: string, access: "full" | "controlled", anchorId?: string) => Promise<"joined" | "waiting">>(
    async () => "joined",
  ),
  setAccess: vi.fn<(hostId: string, access: "full" | "controlled") => Promise<void>>(async () => undefined),
  removeFromNetwork: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
}));

vi.mock("@/runtime/network", () => ({
  accessOf: (hostId: string) => mocks.accessMap[hostId] ?? "full",
  useAccessOf: (hostId: string) => mocks.accessMap[hostId] ?? "full",
  useAccessConflicts: () => mocks.conflicts,
  fullHost: (exceptId?: string) => mocks.fullHost(exceptId),
  unjoinedHosts: () => mocks.unjoined(),
  joinNetwork: (hostId: string, access: "full" | "controlled", anchorId?: string) =>
    anchorId === undefined ? mocks.joinNetwork(hostId, access) : mocks.joinNetwork(hostId, access, anchorId),
  setAccess: (hostId: string, access: "full" | "controlled") => mocks.setAccess(hostId, access),
  removeFromNetwork: (hostId: string) => mocks.removeFromNetwork(hostId),
}));

const boot = vi.hoisted(() => ({
  connectDiscoveredPeer: vi.fn(async () => true),
  connectSavedHost: vi.fn(),
  disconnectHost: vi.fn(async () => undefined),
  reconnectHost: vi.fn(() => true),
  reconfigureHost: vi.fn(),
}));

vi.mock("@/runtime/boot", () => boot);

const sonner = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

vi.mock("sonner", () => ({ toast: sonner.toast }));

function fetchUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

function platform(kind: "desktop" | "browser"): Platform {
  return {
    kind,
    platformName: kind === "desktop" ? "windows" : "web",
    connection: vi.fn(async () => ({ url: "", token: null })),
    openExternal: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
    pickFolder: null,
    revealFolder: null,
    window: null,
  };
}

function welcome(id: string, name: string, capabilities: string[] = []) {
  return {
    host: {
      environmentId: id,
      hostName: name,
      address: null,
      protocolVersion: 2,
      version: "1.0.0",
      capabilities,
      pairingOpen: true,
      machine: null,
    },
    home: "",
    projects: [],
    threads: [],
    harnesses: [],
    usage: [],
    settings: {},
    peers: [],
    access: "full" as const,
    seq: 1,
  };
}

function env(overrides: Partial<EnvironmentState> & Pick<EnvironmentState, "id" | "name">): EnvironmentState {
  return {
    url: `ws://127.0.0.1:8734/${overrides.id}`,
    address: null,
    isLocal: false,
    status: "open",
    welcome: welcome(overrides.id, overrides.name),
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: {},
    peers: [],
    access: "full",
    lastError: null,
    ...overrides,
  };
}

function peer(hostId: string, hostName: string, overrides: Partial<PeerSummary> = {}): PeerSummary {
  return {
    hostId,
    hostName,
    address: "",
    linked: true,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    threads: [],
    clients: [],
    ...overrides,
  };
}

function device(id: string, name: string): Device {
  return {
    id,
    name,
    scopes: [],
    pairedAt: Date.now() - 60_000,
    lastSeenAt: null,
    current: false,
    online: true,
    clientKind: "mobile",
    clientId: "phone",
    peerLink: false,
  };
}

function setHosts(patch: Record<string, unknown> = {}) {
  useHosts.setState({
    hosts: [],
    dismissedPeerIds: [],
    pendingJoins: [],
    revokedPeerIds: [],
    renewableIds: [],
    vouched: {},
    controlled: [],
    ...patch,
  });
}

function renderSection({
  envs,
  hostId,
  kind = "browser",
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
}: {
  envs: EnvironmentState[];
  hostId: string;
  kind?: "desktop" | "browser";
  client?: QueryClient;
}) {
  useAppStore.setState({
    environments: Object.fromEntries(envs.map((entry) => [entry.id, entry])),
    primaryHostId: hostId,
  });
  return render(
    <QueryClientProvider client={client}>
      <PlatformProvider platform={platform(kind)}>
        <DevicesSection envs={envs} hostId={hostId} onPickHost={vi.fn()} />
      </PlatformProvider>
    </QueryClientProvider>,
  );
}

let pairDevice: ReturnType<typeof vi.spyOn>;
let linkPeer: ReturnType<typeof vi.spyOn>;
let unlinkPeer: ReturnType<typeof vi.spyOn>;
let revokeDevice: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  mocks.accessMap = {};
  mocks.conflicts = [];
  mocks.fullHost.mockReset().mockReturnValue("anchor");
  mocks.unjoined.mockReset().mockReturnValue([]);
  mocks.joinNetwork.mockReset().mockResolvedValue("joined");
  mocks.setAccess.mockReset().mockResolvedValue(undefined);
  mocks.removeFromNetwork.mockReset().mockResolvedValue(undefined);
  boot.connectDiscoveredPeer.mockReset().mockResolvedValue(true);
  boot.connectSavedHost.mockReset();
  boot.disconnectHost.mockReset().mockResolvedValue(undefined);
  boot.reconnectHost.mockReset().mockReturnValue(true);
  boot.reconfigureHost.mockReset();
  sonner.toast.mockClear();
  sonner.toast.success.mockClear();
  sonner.toast.error.mockClear();
  sonner.toast.warning.mockClear();
  setHosts();

  vi.spyOn(api, "syncPeers").mockResolvedValue([]);
  vi.spyOn(api, "devices").mockResolvedValue([]);
  vi.spyOn(api, "peers").mockImplementation(async (hostId) => useAppStore.getState().environments[hostId ?? ""]?.peers ?? []);
  vi.spyOn(api, "platformChecks").mockResolvedValue({
    tools: [],
    tailscale: { installed: true, connected: true, dnsName: null, ipv4: null, httpsUrl: null, httpsError: null },
    editors: [],
  });
  vi.spyOn(api, "enableTailscaleHttps").mockResolvedValue({
    installed: true,
    connected: true,
    dnsName: null,
    ipv4: null,
    httpsUrl: "https://alpha.ts.net:8734",
    httpsError: null,
  });
  pairDevice = vi.spyOn(api, "pairDevice").mockImplementation(async (_hostId, access = "full") => ({
    code: access === "full" ? "111111" : "222222",
    expiresAt: Date.now() + 60_000,
    url: "https://alpha.ts.net:8734",
  }));
  linkPeer = vi.spyOn(api, "linkPeer").mockResolvedValue(peer("remote", "Remote"));
  unlinkPeer = vi.spyOn(api, "unlinkPeer").mockResolvedValue(null);
  revokeDevice = vi.spyOn(api, "revokeDevice").mockResolvedValue(null);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = fetchUrl(input);
      if (url.endsWith("/.well-known/m4code/host")) {
        return jsonResponse({ capabilities: [], environmentId: "remote", hostName: "Remote" });
      }
      if (url.endsWith("/pair")) return jsonResponse({ token: "abc", hostName: "Bravo", environmentId: "b" });
      return jsonResponse({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState({ environments: {}, primaryHostId: null });
  setHosts();
  localStorage.clear();
});

describe("DevicesSection device network", () => {
  it("asks for a new code when the add-device choice changes and hides the QR for Controlled only", async () => {
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add a device" }));

    const full = (await screen.findByRole("radio", { name: "Phone, browser or your own computer" })) as HTMLInputElement;
    expect(full.checked).toBe(true);
    expect(pairDevice).toHaveBeenCalledWith("a", "full");
    expect(screen.getByText(/Full access\. It can use and control all your computers\./)).toBeTruthy();
    expect(screen.getByRole("img", { name: "Pairing QR code" })).toBeTruthy();
    expect(document.body.textContent).toContain(
      "Or type it in: on the other device choose Join with a code, then enter alpha and this code.",
    );

    fireEvent.click(screen.getByRole("radio", { name: "Server" }));
    await waitFor(() => expect(pairDevice).toHaveBeenLastCalledWith("a", "controlled"));
    await waitFor(() => expect(screen.queryByRole("img", { name: "Pairing QR code" })).toBeNull());
    expect(screen.getByText(/Controlled only\. You can use it, but it cannot reach your other computers\./)).toBeTruthy();
    expect(document.body.textContent).toContain(
      "On that computer, open Settings → Devices → Join with a code. Enter alpha and this code.",
    );
  });

  it("lists a member nothing links to as not reachable, and lets it be removed", async () => {
    const gone = peer("old", "Old laptop", { linked: false, reachable: false });
    renderSection({ envs: [env({ id: "anchor", name: "Alpha", isLocal: true, peers: [gone] })], hostId: "anchor", kind: "desktop" });
    expect(await screen.findByText("Old laptop")).toBeTruthy();
    expect(screen.getByText("Not reachable")).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Actions for Old laptop" }), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Actions for Old laptop" }));
    expect(await screen.findByRole("menuitem", { name: "Remove from network" })).toBeTruthy();
  });

  it("offers no controlled option when this computer is Controlled only", async () => {
    mocks.accessMap.a = "controlled";
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add a device" }));

    expect(await screen.findByText("This computer is Controlled only. The code gives access to this computer alone.")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Server" })).toBeNull();
    expect(pairDevice).toHaveBeenCalledWith("a", "full");
  });

  it("preselects Controlled only for a headless host and sends the chosen access", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = fetchUrl(input);
      if (url.includes("/.well-known/m4code/host")) return jsonResponse({ capabilities: ["headless"] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));

    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9000" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    await screen.findByRole("radio", { name: /Controlled only/ });
    await waitFor(
      () => expect((screen.getByRole("radio", { name: /Controlled only/ }) as HTMLInputElement).checked).toBe(true),
      { timeout: 1500 },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9000/.well-known/m4code/host",
      expect.objectContaining({ credentials: "omit" }),
    );

    fireEvent.click(screen.getByRole("radio", { name: /Full access/ }));
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() =>
      expect(linkPeer).toHaveBeenCalledWith("http://127.0.0.1:9000", "123456", "full", "a"),
    );
  });

  it("never overrides an access choice already made while the descriptor is loading", async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (fetchUrl(input).includes("/.well-known/m4code/host")) return pending;
        return jsonResponse({});
      }),
    );

    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true, peers: [peer("x", "Xray")] })],
      hostId: "a",
      kind: "desktop",
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9000" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("radio", { name: /Full access/ }));
    resolve(jsonResponse({ capabilities: ["headless"] }));
    await new Promise((done) => setTimeout(done, 350));
    expect((screen.getByRole("radio", { name: /Full access/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("hides the desktop access question unless this computer has peers or the other is headless", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (fetchUrl(input).includes("/.well-known/m4code/host")) return jsonResponse({ capabilities: [] });
        return jsonResponse({});
      }),
    );
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    expect(document.body.textContent).toContain("On a server, run m4code-server pair. Then enter its name and code here.");
    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9000" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    await new Promise((done) => setTimeout(done, 350));
    expect(screen.queryByRole("radio", { name: /Full access/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() => expect(linkPeer).toHaveBeenCalledWith("http://127.0.0.1:9000", "123456", "full", "a"));
  });

  it("disables joining from a computer that is Controlled only", async () => {
    mocks.accessMap.a = "controlled";
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    expect(await screen.findByText("This computer is Controlled only. Add devices from one with Full access.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Join" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("asks the join question in a browser and shows the waiting message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = fetchUrl(input);
        if (url.includes("/.well-known/m4code/host")) return jsonResponse({ capabilities: [] });
        if (url.endsWith("/pair")) return jsonResponse({ token: "abc", hostName: "Bravo", environmentId: "b" });
        return jsonResponse({});
      }),
    );
    mocks.joinNetwork.mockResolvedValue("waiting");
    renderSection({ envs: [env({ id: "a", name: "Alpha" })], hostId: "a" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9000" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect(await screen.findByText("Add Bravo to your network")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Controlled only/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add to network" }));
    await waitFor(() => expect(mocks.joinNetwork).toHaveBeenCalledWith("b", "controlled"));
    expect(await screen.findByText("Bravo joins as soon as both computers are online.")).toBeTruthy();
    expect(boot.connectSavedHost).toHaveBeenCalled();
  });

  it("asks about the new laptop when a PC and a server are already connected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = fetchUrl(input);
        if (url.includes("/.well-known/m4code/host")) return jsonResponse({ capabilities: [] });
        if (url.endsWith("/pair")) return jsonResponse({ token: "abc", hostName: "Laptop", environmentId: "l" });
        return jsonResponse({});
      }),
    );
    renderSection({
      envs: [
        env({
          id: "pc",
          name: "PC",
          address: "http://127.0.0.1:9011",
          welcome: welcome("pc", "PC", []),
        }),
        env({
          id: "server",
          name: "Server",
          address: "http://127.0.0.1:9012",
          welcome: welcome("server", "Server", ["headless"]),
        }),
      ],
      hostId: "pc",
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9000" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect(await screen.findByText("Add Laptop to your network")).toBeTruthy();
    expect(screen.queryByText("Can Server control your other computers?")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add to network" }));
    await waitFor(() => expect(mocks.joinNetwork).toHaveBeenCalledWith("l", "full"));
  });

  it("asks about the already-known headless host and shows when two networks merge", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = fetchUrl(input);
        if (url.includes("127.0.0.1:9001/.well-known")) return jsonResponse({ capabilities: ["headless"] });
        if (url.includes("/.well-known/m4code/host")) return jsonResponse({ capabilities: [] });
        if (url.endsWith("/pair")) return jsonResponse({ token: "abc", hostName: "Bravo", environmentId: "b" });
        return jsonResponse({});
      }),
    );
    boot.connectSavedHost.mockImplementation((host: { id: string; name: string }) => {
      const current = useAppStore.getState().environments;
      useAppStore.setState({
        environments: {
          ...current,
          [host.id]: env({ id: host.id, name: host.name, peers: [peer("d", "Delta")] }),
        },
      });
    });
    renderSection({
      envs: [
        env({
          id: "a",
          name: "Alpha",
          address: "http://127.0.0.1:9001",
          welcome: welcome("a", "Alpha", ["headless"]),
          peers: [peer("c", "Charlie")],
        }),
      ],
      hostId: "a",
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Join with a code" }));
    fireEvent.change(screen.getByLabelText("Machine name"), { target: { value: "127.0.0.1:9002" } });
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect(await screen.findByText("Add Alpha to your network")).toBeTruthy();
    expect(
      await screen.findByText(
        "This merges two networks: 2 and 2 computers. Shared settings and skills merge too, newest first.",
      ),
    ).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("radio", { name: /Controlled only/ }) as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Add to network" }));
    await waitFor(() => expect(mocks.joinNetwork).toHaveBeenCalledWith("a", "controlled", "b"));
  });

  it("shows a banner for an unjoined host and adds it with the chosen access", async () => {
    mocks.unjoined.mockReturnValue([{ anchorId: "a", hostId: "b" }]);
    mocks.fullHost.mockImplementation((exceptId) => (exceptId === "b" ? "a" : null));
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true }),
        env({ id: "b", name: "Bravo", peers: [] }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    expect(await screen.findByText("Bravo is not in your network yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add to network" }));
    expect(await screen.findByText("Add Bravo to your network")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Full access/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add to network" }));
    await waitFor(() => expect(mocks.joinNetwork).toHaveBeenCalledWith("b", "full", "a"));
  });

  it("shows the waiting status instead of Add to network for pending joins", async () => {
    setHosts({ pendingJoins: [{ hostId: "b", access: "full" }] });
    renderSection({ envs: [env({ id: "a", name: "Alpha" }), env({ id: "b", name: "Bravo" })], hostId: "a" });
    expect(await screen.findByText("Bravo is not in your network yet.")).toBeTruthy();
    expect(screen.getByText("Joins when both computers are online")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to network" })).toBeNull();
  });

  it("shows only the controlled badge and changes access in one dialog without a second confirmation", async () => {
    mocks.accessMap = { a: "full", b: "controlled" };
    mocks.fullHost.mockImplementation((exceptId) => (exceptId === "b" ? "a" : null));
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true, peers: [peer("b", "Bravo")] }),
        env({ id: "b", name: "Bravo" }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    expect(await screen.findByText("Bravo")).toBeTruthy();
    expect(screen.getByText("Controlled only")).toBeTruthy();
    expect(screen.queryByText("Full access")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    expect(screen.queryByRole("menuitem", { name: "Disconnect" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change access…" }));
    expect((screen.getByRole("radio", { name: /Controlled only/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Full access/ }));
    expect(
      await screen.findByText("Bravo will be able to run agents and open terminals on all your computers."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change access" }));
    await waitFor(() => expect(mocks.setAccess).toHaveBeenCalledWith("b", "full"));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    mocks.accessMap = { a: "full", b: "full" };
    cleanup();
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true, peers: [peer("b", "Bravo")] }),
        env({ id: "b", name: "Bravo" }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    expect(screen.queryByText("Full access")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change access…" }));
    expect((screen.getByRole("radio", { name: /Full access/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Controlled only/ }));
    expect(
      await screen.findByText("Bravo loses access to your other computers right away. Computers that are off follow when they return."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change access" }));
    await waitFor(() => expect(mocks.setAccess).toHaveBeenLastCalledWith("b", "controlled"));

    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from network" }));
    expect(
      await screen.findByText("Every computer revokes its access. It needs a new code to come back."),
    ).toBeTruthy();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from network" }));
    await waitFor(() => expect(mocks.removeFromNetwork).toHaveBeenCalledWith("b"));
  });

  it("keeps Disconnect when no other full host is connected", async () => {
    mocks.fullHost.mockReturnValue(null);
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true }),
        env({ id: "b", name: "Bravo" }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    expect(await screen.findByRole("menuitem", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Remove from network" })).toBeNull();
  });

  it("offers Disconnect for a connected host outside the anchor's peers without unlinking the network", async () => {
    mocks.fullHost.mockImplementation((exceptId) => (exceptId === "b" ? "a" : null));
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true, peers: [] }),
        env({ id: "b", name: "Bravo" }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    expect(await screen.findByRole("menuitem", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Change access…" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Remove from network" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    expect(await screen.findByText("This device stops using Bravo. The network does not change.")).toBeTruthy();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(boot.disconnectHost).toHaveBeenCalledWith("b"));
    expect(unlinkPeer).not.toHaveBeenCalled();
  });

  it("lets a browser sign out of one computer beside removing it from the network", async () => {
    mocks.fullHost.mockImplementation((exceptId) => (exceptId === "b" ? "a" : "b"));
    renderSection({
      envs: [env({ id: "a", name: "Alpha", peers: [peer("b", "Bravo")] }), env({ id: "b", name: "Bravo", peers: [peer("a", "Alpha")] })],
      hostId: "a",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    expect(await screen.findByRole("menuitem", { name: "Remove from network" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(boot.disconnectHost).toHaveBeenCalledWith("b"));
    expect(unlinkPeer).not.toHaveBeenCalled();
  });

  it("lets a Controlled only computer leave, though it sees no peers", async () => {
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true, access: "controlled" })], hostId: "a", kind: "desktop" });
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Alpha" }));
    expect(await screen.findByRole("menuitem", { name: "Leave network" })).toBeTruthy();
  });

  it("lets the local computer leave the network when it has peers", async () => {
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true, peers: [peer("b", "Bravo")] }),
        env({ id: "b", name: "Bravo" }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Alpha" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Leave network" }));
    expect(
      await screen.findByText("This computer leaves the network, and every device paired with it is signed out."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave network" }));
    await waitFor(() => expect(unlinkPeer).toHaveBeenCalledWith("a", "a"));
  });

  it("shows an access conflict at the top of the Devices section", async () => {
    mocks.conflicts = [{ firstId: "a", secondId: "b" }];
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    expect(await screen.findByText("Alpha and Bravo disagree about who is in control")).toBeTruthy();
  });

  it("uses the network-wide revocation confirmation for a client", async () => {
    vi.spyOn(api, "devices").mockResolvedValue([device("d1", "Safari on iPhone")]);
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true })],
      hostId: "a",
      kind: "desktop",
    });
    expect(await screen.findByText("Safari on iPhone")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]!);
    expect(
      await screen.findByText(
        "This signs Safari on iPhone out of every computer. Computers that are off follow when they return.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revokeDevice).toHaveBeenCalledWith("d1", "a"));
  });

  it("shows why an offline host is unreachable instead of sitting greyed out", async () => {
    renderSection({
      envs: [
        env({ id: "a", name: "Alpha", isLocal: true }),
        env({ id: "b", name: "Bravo", status: "offline", lastError: "Cannot reach this computer." }),
      ],
      hostId: "a",
      kind: "desktop",
    });
    expect(await screen.findByText("Cannot reach this computer.")).toBeTruthy();
  });

  it("turns the no-QR dead end into an Enable HTTPS action", async () => {
    pairDevice.mockImplementation(async () => ({
      code: "111111",
      expiresAt: Date.now() + 60_000,
      url: "http://100.64.0.5:8734",
    }));
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add a device" }));

    expect(await screen.findByText(/Remote access needs HTTPS to pair a phone by scanning\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable HTTPS" }));
    await waitFor(() => expect(api.enableTailscaleHttps).toHaveBeenCalledWith("a"));
  });

  it("warns when Tailscale HTTPS is broken and offers to enable it", async () => {
    vi.mocked(api.platformChecks).mockResolvedValue({
      tools: [],
      tailscale: {
        installed: true,
        connected: true,
        dnsName: "alpha.tailnet.ts.net",
        ipv4: "100.64.0.5",
        httpsUrl: null,
        httpsError: "serve: certificate error",
      },
      editors: [],
    });
    renderSection({ envs: [env({ id: "a", name: "Alpha", isLocal: true })], hostId: "a", kind: "desktop" });

    expect(await screen.findByText("serve: certificate error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable HTTPS" }));
    await waitFor(() => expect(api.enableTailscaleHttps).toHaveBeenCalledWith("a"));
  });

  it("renames a saved host with an alias that shows at once", async () => {
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));

    fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Work Mac" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(useHosts.getState().hosts[0]?.alias).toBe("Work Mac"));
    // The card and the mounted environment show the alias without waiting for a welcome.
    expect(await screen.findByText("Work Mac")).toBeTruthy();
    expect(useAppStore.getState().environments["b"]?.name).toBe("Work Mac");
  });

  it("moves a saved host to a new Tailscale address and refuses one outside Tailscale", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = fetchUrl(input);
        if (url.includes("bravo.tailnet.ts.net") && url.endsWith("/.well-known/m4code/host")) {
          return jsonResponse({ capabilities: [], environmentId: "b", hostName: "Bravo" });
        }
        return jsonResponse({});
      }),
    );
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit address…" }));

    const input = await screen.findByLabelText("Host address");
    // A LAN address is refused with the reason, and nothing moves.
    fireEvent.change(input, { target: { value: "192.168.1.42:8734" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/not a Tailscale address/)).toBeTruthy();
    expect(useHosts.getState().hosts[0]!.url).toBe("ws://100.64.0.5:8734/ws");
    expect(boot.reconfigureHost).not.toHaveBeenCalled();

    // A Tailscale name that answers as the same computer normalizes, saves, and moves the live connection at once.
    fireEvent.change(input, { target: { value: "bravo.tailnet.ts.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(useHosts.getState().hosts[0]!.url).toBe("wss://bravo.tailnet.ts.net:8734/ws"));
    expect(boot.reconfigureHost).toHaveBeenCalledWith("b");
  });

  it("leaves the saved address and the live connection untouched when the new address answers as another computer", async () => {
    // The default fetch mock answers every host descriptor as environmentId "remote", not "b".
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit address…" }));

    fireEvent.change(await screen.findByLabelText("Host address"), { target: { value: "bravo.tailnet.ts.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/Could not verify this computer at that address/)).toBeTruthy();
    expect(useHosts.getState().hosts[0]!.url).toBe("ws://100.64.0.5:8734/ws");
    expect(boot.reconfigureHost).not.toHaveBeenCalled();
  });

  it("disables Save and shows Checking… while the new address is being verified", async () => {
    let resolveFetch!: (response: Response) => void;
    const gate = new Promise<Response>((done) => {
      resolveFetch = done;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (fetchUrl(input).endsWith("/.well-known/m4code/host")) return gate;
        return jsonResponse({});
      }),
    );
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Bravo");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit address…" }));
    fireEvent.change(await screen.findByLabelText("Host address"), { target: { value: "bravo.tailnet.ts.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const checking = screen.getByRole("button", { name: "Checking…" }) as HTMLButtonElement;
    expect(checking.disabled).toBe(true);

    resolveFetch(jsonResponse({ capabilities: [], environmentId: "b", hostName: "Bravo" }));
    await waitFor(() => expect(useHosts.getState().hosts[0]!.url).toBe("wss://bravo.tailnet.ts.net:8734/ws"));
    expect(boot.reconfigureHost).toHaveBeenCalledWith("b");
  });

  it("toasts the live display name, alias included, when the address moves", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = fetchUrl(input);
        if (url.includes("bravo.tailnet.ts.net") && url.endsWith("/.well-known/m4code/host")) {
          return jsonResponse({ capabilities: [], environmentId: "b", hostName: "Bravo" });
        }
        return jsonResponse({});
      }),
    );
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t", alias: "Work Mac" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });
    await screen.findByText("Work Mac");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Work Mac" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit address…" }));
    fireEvent.change(await screen.findByLabelText("Host address"), { target: { value: "bravo.tailnet.ts.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(sonner.toast.success).toHaveBeenCalledWith("Connecting to Work Mac at the new address"),
    );
  });

  it("scans again when reopened after environment and peer changes while closed", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const devices = vi.spyOn(api, "devices").mockResolvedValue([]);
    const first = renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true })],
      hostId: "a",
      kind: "desktop",
      client,
    });
    await waitFor(() => expect(devices).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const callsBefore = devices.mock.calls.length;
    first.unmount();

    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true, peers: [peer("b", "Bravo")] })],
      hostId: "a",
      kind: "desktop",
      client,
    });
    await waitFor(() => expect(devices.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("shows a renamed host's new alias in the client rows without waiting for the next scan", async () => {
    vi.spyOn(api, "devices").mockImplementation(async (hostId) =>
      hostId === "b" ? [device("d1", "Safari on iPhone")] : [],
    );
    setHosts({ hosts: [{ id: "b", name: "Bravo", url: "ws://100.64.0.5:8734/ws", token: "t" }] });
    renderSection({
      envs: [env({ id: "a", name: "Alpha", isLocal: true }), env({ id: "b", name: "Bravo" })],
      hostId: "a",
      kind: "desktop",
    });

    expect(await screen.findByText("Safari on iPhone")).toBeTruthy();
    expect(document.body.textContent).toContain("Paired on Bravo");

    fireEvent.click(screen.getByRole("button", { name: "Actions for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
    fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Work Mac" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(document.body.textContent).toContain("Paired on Work Mac"));
  });
});
