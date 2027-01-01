import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { failure } from "../base/errors.ts";
import type { Client } from "../server/client.ts";
import type { TailscaleInfo } from "../server/tailscale.ts";
import { defaultSettings } from "../store/settings.ts";
import { editorFromId, editorId, platformMethods, type PlatformHost } from "./platform-methods.ts";

const client: Client = {
  connection: "a",
  identity: { device: null, scopes: ["read", "write"] },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => false,
};

test("editors round trip through their ids", () => {
  for (const editor of ["VsCode", "Zed"] as const) expect(editorFromId(editorId(editor))).toBe(editor);
  expect(editorFromId("emacs")).toBe(null);
});

test("HTTPS refusals are ordered and failed or successful enable updates server state", async () => {
  const settings = defaultSettings();
  let port: number | null = null;
  let info: TailscaleInfo = { installed: false, connected: false, dnsName: null, ipv4: null };
  let saved: readonly [string | null, string | null] | null = null;
  const host: PlatformHost = {
    settings: { current: settings, set: () => null },
    folders: { allows: () => false },
    network: { port: () => port },
  };
  const call = platformMethods(host, {
    publicUrl: () => null,
    httpsError: () => null,
    setPublicUrl: (url, error) => {
      saved = [url, error];
    },
    tailscale: Effect.sync(() => info),
    enableHttps: () => Effect.fail(failure("serve refused")),
  });
  const refused = async (code: string, message: string) =>
    expect(await Effect.runPromise(call(client, "platform.enableTailscaleHttps", {}).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code, message },
    });
  settings.tailscale_serve = false;
  await refused("failed", "Turn on Remote access in Settings > Devices and restart m4code first.");
  settings.tailscale_serve = true;
  await refused("unsupported", "Tailscale is not installed on this machine.");
  info = { ...info, installed: true };
  await refused("failed", "Tailscale is not connected. Sign in to Tailscale first.");
  info = { ...info, connected: true };
  await refused(
    "failed",
    "MagicDNS is not enabled on your tailnet. Enable MagicDNS and HTTPS Certificates in the Tailscale admin console.",
  );
  info = { ...info, dnsName: "host.tail" };
  await refused("failed", "The host is not listening yet.");
  port = 1234;
  await refused("failed", "serve refused");
  expect(saved).toEqual([null, "serve refused"]);
  const good = platformMethods(host, {
    publicUrl: () => null,
    httpsError: () => "old",
    setPublicUrl: (url, error) => {
      saved = [url, error];
    },
    tailscale: Effect.sync(() => info),
    enableHttps: (listen, dns) => {
      expect([listen, dns]).toEqual([1234, "host.tail"]);
      return Effect.succeed("https://host.tail");
    },
  });
  expect(await Effect.runPromise(good(client, "platform.enableTailscaleHttps", {}))).toEqual({
    ...info,
    httpsUrl: "https://host.tail",
    httpsError: null,
  });
  expect(saved).toEqual(["https://host.tail", null]);

  const prev = process.env["M4CODE_NO_TAILSCALE"];
  process.env["M4CODE_NO_TAILSCALE"] = "1";
  try {
    let called = false;
    const blocked = platformMethods(host, {
      publicUrl: () => null,
      httpsError: () => null,
      setPublicUrl: () => undefined,
      tailscale: Effect.sync(() => info),
      enableHttps: () => {
        called = true;
        return Effect.succeed("https://host.tail");
      },
    });
    expect(await Effect.runPromise(blocked(client, "platform.enableTailscaleHttps", {}).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "failed", message: "Tailscale HTTPS is disabled in this environment." },
    });
    expect(called).toBe(false);
  } finally {
    if (prev === undefined) delete process.env["M4CODE_NO_TAILSCALE"];
    else process.env["M4CODE_NO_TAILSCALE"] = prev;
  }
});

test("opening refuses missing and disallowed folders before selecting an editor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "platform-"));
  let allowed = false;
  try {
    const call = platformMethods(
      {
        settings: { current: defaultSettings(), set: () => null },
        folders: { allows: () => allowed },
        network: { port: () => null },
      },
      { publicUrl: () => null, httpsError: () => null, setPublicUrl: () => undefined },
    );
    for (const method of ["platform.openEditor", "platform.reveal"]) {
      expect(await Effect.runPromise(call(client, method, { path: join(dir, "missing") }).pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { code: "not_found", message: `${join(dir, "missing")} is not a folder on this machine.` },
      });
      expect(await Effect.runPromise(call(client, method, { path: dir }).pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { code: "forbidden", message: "That folder is outside the folders m4code may read." },
      });
    }
    allowed = true;
    expect(
      await Effect.runPromise(call(client, "platform.openEditor", { path: dir, editor: "emacs" }).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { code: "bad_request", message: "There is no editor called emacs." } });
    expect(await Effect.runPromise(call(client, "platform.openEditor", { path: 3 }).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "bad_request" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("editor wire ids are stable", async () => {
  expect(await Effect.runPromise(Effect.succeed([editorId("VsCode"), editorId("Zed")]))).toEqual(["vscode", "zed"]);
});
