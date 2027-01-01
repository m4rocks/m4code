import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, test } from "vite-plus/test";

import { isDevBuild } from "../datadir.ts";
import { exposesOnTailnet, readStatus, servesTailnetHttps, tailnetPlan, tailnetPort } from "./tailscale.ts";

describe("tailnet rules read from the Rust host", () => {
  test("a packaged spike is not a dev build", () => {
    // electron/identity.ts: release sets M4CODE_RELEASE=1, spike sets M4CODE_FLAVOR=spike, dev sets neither.
    expect(isDevBuild("1", "")).toBe(false);
    expect(isDevBuild("1", "spike")).toBe(false);
    expect(isDevBuild("", "spike")).toBe(false);
    expect(isDevBuild("", "")).toBe(true);
    expect(isDevBuild(undefined, undefined)).toBe(true);
  });

  test("the dev port is 8735 and release, including a packaged spike, is 8734", () => {
    expect(tailnetPort(true)).toBe(8735);
    expect(tailnetPort(false)).toBe(8734);
    // The build's defines are literal values: run the module in a child with the spike's environment so Vite's own
    // constants of this test process are not what is being read.
    const module = pathToFileURL(join(import.meta.dirname, "../datadir.ts")).href;
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { DEV } from ${JSON.stringify(module)}; console.log(DEV);`],
      { cwd: join(import.meta.dirname, "../.."), env: { ...process.env, M4CODE_FLAVOR: "spike", M4CODE_RELEASE: "" }, encoding: "utf8" },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe("false");
  });

  test("the listener follows loopback and tailscale_serve; HTTPS Serve is skipped whenever M4CODE_ACP_SERVER is set", () => {
    // Rust: if loopback && tailscale_serve { let https = var_os("M4CODE_ACP_SERVER").is_none(); spawn(expose...) }
    expect(exposesOnTailnet(true, true)).toBe(true);
    expect(exposesOnTailnet(true, false)).toBe(false);
    expect(exposesOnTailnet(false, true)).toBe(false);

    expect(servesTailnetHttps({})).toBe(true);
    expect(servesTailnetHttps({ M4CODE_ACP_SERVER: "D:\\missing\\fake-agent.exe" })).toBe(false);
    expect(servesTailnetHttps({ M4CODE_ACP_SERVER: "" })).toBe(false);
    expect(servesTailnetHttps({ M4CODE_NO_TAILSCALE: "1" })).toBe(false);
    expect(servesTailnetHttps({ M4CODE_NO_TAILSCALE: "" })).toBe(false);

    expect(tailnetPlan(true, true, {})).toEqual({ listen: true, https: true });
    // A fake-agent test or a packaged spike started with the marker still makes no tailscale serve command, while the
    // listener itself follows the same loopback && tailscale_serve rule as Rust.
    expect(tailnetPlan(true, true, { M4CODE_ACP_SERVER: "D:\\missing\\fake-agent.exe" })).toEqual({ listen: true, https: false });
    expect(tailnetPlan(false, true, {})).toEqual({ listen: false, https: false });
    expect(tailnetPlan(true, false, {})).toEqual({ listen: false, https: false });
  });

  test("status parsing reads only the fields the host uses from a fake status document", () => {
    expect(
      readStatus({
        BackendState: "Running",
        Self: { Online: true, DNSName: "desk.tailnet.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"] },
      }),
    ).toEqual({ connected: true, ipv4: "100.101.102.103", dnsName: "desk.tailnet.ts.net" });
    expect(readStatus({ BackendState: "Stopped", Self: { Online: false, TailscaleIPs: [] } })).toEqual({
      connected: false,
      ipv4: null,
      dnsName: null,
    });
  });
});
